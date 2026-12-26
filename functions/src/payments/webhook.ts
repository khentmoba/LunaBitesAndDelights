import { onRequest, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import * as crypto from 'crypto';
import { paymongoSecret, paymongoWebhookSecret } from '../secrets';
import { clientIpFromRequest, enforceFixedWindowRateLimit } from '../util/security';
import {
  paymongoAuthHeader,
  fetchCheckoutSessionDetailed,
  resolveOrderDocId,
  hasPaidPayment,
  paidPaymentAmountCentavos,
  paidPaymentRejectionDetail,
  hasFailedPayment,
  firstPaymentId,
  markOrderPaymentFailed,
  recordPaymentException,
} from './paymongo';
import { settleVerifiedPaidSession } from './settlement';

export { resolveOrderDocId };

const MAX_SIG_AGE_SEC = 300;
const WEBHOOK_RATE_WINDOW_MS = 60 * 1000;
const WEBHOOK_RATE_MAX = 120;

// Invalid-signature tripwire (2026-12-12 audit): a wrong/unprovisioned
// PAYMONGO_WEBHOOK_SECRET makes every delivery 401 with only the per-request
// warn below, indistinguishable from forgery — verified money (e.g. a
// pre-switch AWAITING_PAYMENT session) silently stops settling. Mirror the
// inconclusive-revocation counter in util/security.ts: count 'invalid'
// verdicts per instance and emit ONE error-level line naming the likely
// misconfiguration at a sustained rate (≥20 in 5 min), then reset. 401/500
// semantics are unchanged.
export const INVALID_SIG_WINDOW_MS = 5 * 60 * 1000;
export const INVALID_SIG_THRESHOLD = 20;
const invalidSigAt: number[] = [];

/** Clears the invalid-signature counter (tests only). */
export function resetInvalidSignatureCounter(): void {
  invalidSigAt.length = 0;
}

let invalidSigWarnedAt = 0;
/** Min gap between per-verdict warn lines (audit L2): a forgery flood is
 * countered in `invalidSigAt` and surfaced by the threshold error, but the
 * per-instance warn line itself is throttled so invalid deliveries cannot
 * amplify log volume/cost. The counter and threshold semantics below are
 * unchanged (the ≥20-in-5-min error still fires). */
export const INVALID_SIG_WARN_MIN_GAP_MS = 60 * 1000;

export function recordInvalidSignatureVerdict(nowMs = Date.now()): void {
  invalidSigAt.push(nowMs);
  // Throttled structured line (audit L2): per-instance warn at most once
  // per minute; the counter + threshold error below remain the fleet
  // signal a log-based alert keys on.
  if (nowMs - invalidSigWarnedAt >= INVALID_SIG_WARN_MIN_GAP_MS) {
    invalidSigWarnedAt = nowMs;
    logger.warn('PAYMONGO_WEBHOOK_INVALID_SIGNATURE');
  }
  while (invalidSigAt.length && invalidSigAt[0] < nowMs - INVALID_SIG_WINDOW_MS) {
    invalidSigAt.shift();
  }
  if (invalidSigAt.length >= INVALID_SIG_THRESHOLD) {
    logger.error(
      `PayMongo webhook: ${invalidSigAt.length} invalid signatures in the last ${INVALID_SIG_WINDOW_MS}ms; PAYMONGO_WEBHOOK_SECRET is likely wrong or unprovisioned (every delivery 401s and verified money cannot settle). Check Secret Manager.`,
    );
    invalidSigAt.length = 0;
  }
}

/**
 * Extracts `{ type, sessionId }` from PayMongo's JSON:API webhook envelope
 * (`data.attributes.{type, data.id}`) as well as flat legacy payloads (`data.{type, data.id}`).
 */
export function extractPaymongoWebhookEvent(
  body: unknown,
): { type: string; sessionId: string } | null {
  const root = (body as { data?: any } | null | undefined)?.data;
  if (!root || typeof root !== 'object') return null;
  const candidate =
    root.attributes && typeof root.attributes === 'object' && typeof root.attributes.type === 'string'
      ? root.attributes
      : root;
  const type = typeof candidate?.type === 'string' ? candidate.type : '';
  const rawId = candidate?.data?.id;
  const sessionId = typeof rawId === 'string' ? rawId : '';
  if (!type || !sessionId) return null;
  return { type, sessionId };
}

export type PaymongoSignatureVerdict = 'valid' | 'stale-timestamp' | 'invalid';

/**
 * Classifies a PayMongo signature header. `stale-timestamp` means the HMAC
 * itself verified but the signed timestamp is outside the freshness window:
 * the delivery is authentic (a delayed redelivery or clock skew), so the
 * caller persists a durable paymentExceptions row before still rejecting it
 * with 401 — never accept stale signatures (replay risk), but never drop
 * verified money silently either.
 */
export function verifyPaymongoSignatureDetailed(
  sigHeader: string | string[] | undefined,
  rawBody: Buffer | string | undefined,
  webhookSecret: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): PaymongoSignatureVerdict {
  if (!sigHeader || typeof sigHeader !== 'string') return 'invalid';
  const parts = Object.fromEntries(
    sigHeader.split(',').map((p) => {
      const idx = p.indexOf('=');
      return idx > 0 ? [p.slice(0, idx).trim(), p.slice(idx + 1).trim()] : ['', ''];
    }),
  );
  const t = parts.t;
  const sigs = [parts.li, parts.te].filter((s): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/i.test(s));
  if (!t || !/^\d{1,12}$/.test(t) || sigs.length === 0) return 'invalid';
  const ts = Number(t);
  if (!Number.isFinite(ts)) return 'invalid';
  if (!webhookSecret) return 'invalid'; // HMAC is mandatory; do not accept format-only signatures.
  if (!rawBody) return 'invalid';
  const payload = `${t}.${Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody}`;
  const expected = crypto.createHmac('sha256', webhookSecret).update(payload).digest('hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  const hmacOk = sigs.some((sig) => {
    const sigBuf = Buffer.from(sig, 'hex');
    return expectedBuf.length === sigBuf.length && crypto.timingSafeEqual(expectedBuf, sigBuf);
  });
  if (!hmacOk) return 'invalid';
  return Math.abs(nowSec - ts) > MAX_SIG_AGE_SEC ? 'stale-timestamp' : 'valid';
}

export function verifyPaymongoSignature(
  sigHeader: string | string[] | undefined,
  rawBody: Buffer | string | undefined,
  webhookSecret: string | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  return verifyPaymongoSignatureDetailed(sigHeader, rawBody, webhookSecret, nowSec) === 'valid';
}

export type PaidSessionCheck =
  | { ok: true; docId: string; paidCentavos: number }
  | { ok: false; reason: string };

/**
 * What a verified paid session can be applied to. A session with no order
 * reference, or a paid payment with no integer amount, is money we cannot
 * attach to an order, so the caller reports it instead of dropping the event.
 */
export function checkPaidSession(attrs: any, payments: any[] | null): PaidSessionCheck {
  const docId = resolveOrderDocId(attrs);
  if (!docId) return { ok: false, reason: 'has no order reference; nothing was marked PAID' };
  const paidCentavos = paidPaymentAmountCentavos(payments);
  if (paidCentavos === null) {
    // D3: a currency-rejected payment (integer amount present, currency
    // missing/non-PHP) must not read as "no integer paid amount" — name the
    // currency failure so the recorded reason keeps the paid amount visible.
    const detail = paidPaymentRejectionDetail(payments);
    const reason = detail.kind === 'currency'
      ? `for order ${docId} reported paid amount ${detail.amountCentavos ?? 'unknown'} centavos in ${detail.currency} (not PHP); it stays unpaid for review`
      : `for order ${docId} reported no integer paid amount; it stays unpaid for review`;
    return { ok: false, reason };
  }
  return { ok: true, docId, paidCentavos };
}

export const paymongoWebhook = onRequest(
  // Parity with the sibling callables (120s): the settlement/exception
  // transactions under contention plus the 10s PayMongo fetch must not
  // trip the 60s platform default; a timeout here only yields a redelivery.
  { secrets: [paymongoSecret, paymongoWebhookSecret], timeoutSeconds: 120 },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).send('Method Not Allowed');
      return;
    }
    try {
      const webhookSecret = paymongoWebhookSecret.value().trim();
      const verdict = verifyPaymongoSignatureDetailed(
        req.headers['paymongo-signature'],
        (req as any).rawBody,
        webhookSecret,
      );
      // HMAC-verified deliveries (valid or stale) consume the fixed-window
      // rate limit BEFORE any durable write: authentic-but-stale replays
      // used to force a Firestore transaction per delivery with no
      // throttling. Invalid signatures never reach the limiter (they carry
      // no verified money and must not burn the legitimate sender's bucket).
      if (verdict !== 'invalid') {
        const clientIp = clientIpFromRequest(req) || 'unknown';
        try {
          await enforceFixedWindowRateLimit(
            `webhook:paymongo:${clientIp}`,
            WEBHOOK_RATE_MAX,
            WEBHOOK_RATE_WINDOW_MS,
          );
        } catch (rateErr) {
          if (rateErr instanceof HttpsError && rateErr.code === 'resource-exhausted') {
            res.status(429).send('Too Many Requests');
            return;
          }
          logger.error('PayMongo webhook rate-limit check failed:', rateErr);
          res.status(500).send('Retry');
          return;
        }
      }
      if (verdict !== 'valid') {
        if (verdict === 'stale-timestamp') {
          // HMAC verified but the signed timestamp is outside the freshness
          // window (delayed redelivery or clock skew). Still 401 — stale
          // signatures must never settle (replay risk) — but an authentic
          // paid event gets a durable paymentExceptions row so ops can
          // reconcile, instead of a warn log only. Non-paid event types
          // carry no verified money, so they stay log-only and never
          // pollute the reconciliation queue.
          const staleEvent = extractPaymongoWebhookEvent(req.body);
          const staleSessionId = staleEvent?.sessionId && /^[A-Za-z0-9_-]{4,128}$/.test(staleEvent.sessionId)
            ? staleEvent.sessionId
            : '';
          const isPaidEvent = staleEvent?.type === 'checkout_session.payment.paid';
          logger.error(
            `PayMongo webhook HMAC valid but timestamp stale (event ${staleEvent?.type || 'unknown'}${staleSessionId ? `, session ${staleSessionId}` : ''}); rejecting with 401${isPaidEvent ? ' and recording for reconciliation' : ''}`,
          );
          // Mirror the valid-verdict branches: a failed durable write must
          // not fall through to 401 — PayMongo may never redeliver a 401,
          // leaving verified money only in logs. 500 asks for redelivery
          // (a fresh signature takes the valid path); the exception writer
          // is idempotent by session-derived doc id, so the retry is safe.
          let stalePersistFailed = false;
          if (isPaidEvent && staleSessionId) {
            try {
              await recordPaymentException(getFirestore(), {
                sessionId: staleSessionId,
                reason: 'PayMongo webhook HMAC verified but signature timestamp stale/outside freshness window (HMAC-claimed paid event, not API-corroborated); rejected 401, needs staff review',
                source: 'webhook',
              });
            } catch (err) {
              stalePersistFailed = true;
              logger.error(`Failed to persist stale-signature payment exception for session ${staleSessionId}`, err);
            }
          }
          if (stalePersistFailed) {
            res.status(500).send('Retry');
            return;
          }
        } else {
          // R5: a missing rawBody with a present signature header means the
          // framework did not populate the signed bytes — every delivery
          // would 401 silently (verified money dropped, only a warn). Log at
          // error so this ops-visible failure mode is distinguishable from a
          // genuinely bad/forged signature.
          const rawPresent = (req as any).rawBody !== undefined && (req as any).rawBody !== null;
          const sigPresent = Boolean(req.headers['paymongo-signature']);
          if (!rawPresent && sigPresent) {
            logger.error(
              'PayMongo webhook: signature header present but rawBody missing — signed bytes unavailable; cannot verify. Check the Functions framework raw-body population.',
            );
                  } else {
            // Tripwire: a wrong/unprovisioned PAYMONGO_WEBHOOK_SECRET makes
            // every delivery land here — count verdicts so a sustained rate
            // errors loudly naming the likely misconfig instead of warn-only
            // invisibility (2026-12-12 audit). recordInvalidSignatureVerdict
            // emits its own throttled warn (audit L2), so no per-delivery
            // warn line here. 401 semantics unchanged.
            recordInvalidSignatureVerdict();
          }
        }
        res.status(401).send('Invalid signature');
        return;
      }

      const event = extractPaymongoWebhookEvent(req.body);
      if (!event) {
        // Verified signature but an unparseable envelope: 200 is correct
        // (a retry cannot fix a shape mismatch), but warn-only is invisible
        // to alerting — if PayMongo changes its envelope, verified paid
        // events would be dropped silently (audit F5). Log at error naming
        // the top-level shape present (no payload contents).
        const shape = req.body && typeof req.body === 'object'
          ? Object.keys(req.body as Record<string, unknown>).sort().join(',')
          : typeof req.body;
        logger.error(`Invalid webhook payload (verified signature, unparseable envelope); top-level keys: ${shape || '(none)'}`);
        res.status(200).send('OK');
        return;
      }
      logger.info(`PayMongo webhook received: ${event.type}`);
      const sessionId = event.sessionId;
      if (!/^[A-Za-z0-9_-]{4,128}$/.test(sessionId)) {
        logger.error(`Invalid PayMongo session id in webhook (length ${sessionId.length})`);
        res.status(200).send('OK');
        return;
      }

      if (event.type === 'checkout_session.payment.paid') {
        const fetched = await fetchCheckoutSessionDetailed(sessionId, paymongoAuthHeader(true));
        if (fetched.status === 'not_found') {
          // Verified signature, but the session lookup 400/404s — PayMongo
          // can lag behind its own webhooks right after a payment. This is
          // verified money: acking 200 would drop it permanently. Ask
          // PayMongo to redeliver (500); settlement is idempotent.
          logger.warn(`PayMongo session ${sessionId} not found on paid webhook — asking for redelivery`);
          res.status(500).send('Retry');
          return;
        }
        if (fetched.status === 'auth_error') {
          // Rotated/revoked PAYMONGO_SECRET_KEY (401/403): permanent config
          // rot, not a transient blip (P2-4). Retrying forever leaves
          // verified money with no reconciliation record, so persist an
          // exception row (session known, amount unknown) and ack — the
          // staff Payments screen is the ops queue for it.
          logger.error(`PayMongo auth rejected (401/403) fetching paid session ${sessionId}; PAYMONGO_SECRET_KEY may be rotated/revoked`);
          let persistFailed = false;
          try {
            await recordPaymentException(getFirestore(), {
              sessionId,
              reason: 'PayMongo secret rejected (401/403) on paid webhook fetch; amount unknown, needs staff review',
              source: 'webhook',
            });
          } catch (err) {
            persistFailed = true;
            logger.error(`Failed to persist auth-error payment exception for session ${sessionId}`, err);
          }
          if (persistFailed) {
            res.status(500).send('Retry');
            return;
          }
          res.status(200).send('OK');
          return;
        }
        if (fetched.status !== 'ok') {
          logger.error(`Transient failure fetching PayMongo session ${sessionId}`);
          res.status(500).send('Retry');
          return;
        }
        const session = fetched.session;
        if (!hasPaidPayment(session.payments)) {
          logger.warn(`Webhook for ${sessionId} failed API verification — ignored`);
          res.status(200).send('OK');
          return;
        }
        const attrs = session.attributes;
        const refNumber = String(attrs.reference_number || '');
        const paid = checkPaidSession(attrs, session.payments);
        if (!paid.ok) {
          // Money arrived but cannot be attached to an order: persist an open
          // reconciliation record instead of dropping the event silently.
          logger.error(`Paid PayMongo session ${sessionId} (ref ${refNumber || 'none'}) ${paid.reason}`);
          let persistFailed = false;
          try {
            // D3: keep the raw integer amount of a currency-rejected payment
            // visible to staff (only the settled PHP value stays null on the
            // "no order reference" / amount-less paths).
            const rejectDetail = paidPaymentRejectionDetail(session.payments);
            await recordPaymentException(getFirestore(), {
              sessionId,
              paymentId: firstPaymentId(session.payments),
              referenceNumber: refNumber,
              paidCentavos: rejectDetail.kind === 'currency' ? rejectDetail.amountCentavos : paidPaymentAmountCentavos(session.payments),
              reason: paid.reason,
              source: 'webhook',
            });
          } catch (err) {
            persistFailed = true;
            logger.error(`Failed to persist payment exception for session ${sessionId}`, err);
          }
          // A failed write must not ack 200: PayMongo would never redeliver
          // and verified money would have no reconciliation entry. The writer
          // is idempotent by session-derived doc id, so the retry is safe.
          if (persistFailed) {
            res.status(500).send('Retry');
            return;
          }
          res.status(200).send('OK');
          return;
        }
        const orderRef = getFirestore().collection('orders').doc(paid.docId);
        const outcome = await settleVerifiedPaidSession({
          orderRef,
          orderDocId: paid.docId,
          sessionId,
          payments: session.payments,
          referenceNumber: refNumber,
          source: 'webhook',
          bindingsVerified: true,
        });
        if (outcome.status === 'applied') {
          logger.info(`Order ${paid.docId} marked as PAID via verified webhook`);
        }
        // The settlement fell into an exception branch but the durable
        // paymentExceptions write failed: ack 500 so PayMongo redelivers
        // instead of silently dropping verified money (B1). The writer is
        // idempotent by session-derived doc id, so the retry is safe.
        if (outcome.exceptionPersistFailed) {
          logger.error(
            `Payment exception persist failed for session ${sessionId} (${outcome.status}); asking PayMongo to retry`,
          );
          res.status(500).send('Retry');
          return;
        }
      }

      if (event.type === 'checkout_session.payment.failed') {
        const fetched = await fetchCheckoutSessionDetailed(sessionId, paymongoAuthHeader(true));
        if (fetched.status === 'not_found') {
          // Same lookup-lag gap as payment.paid: the session may simply not
          // be replicated yet. Redelivery is safe (markOrderPaymentFailed
          // is session-bound) and beats leaving the order AWAITING_PAYMENT
          // until the 24h expiry sweep.
          logger.warn(`PayMongo session ${sessionId} not found on payment.failed webhook — asking for redelivery`);
          res.status(500).send('Retry');
          return;
        }
        if (fetched.status === 'auth_error') {
          // Permanent config rot (P2-4): log loudly and ack — there is no
          // verified money at stake on a failed-payment event, and the
          // unpaid order still expires on its own. (The paid path above
          // records a paymentExceptions row instead.)
          logger.error(`PayMongo auth rejected (401/403) fetching failed session ${sessionId}; PAYMONGO_SECRET_KEY may be rotated/revoked`);
          res.status(200).send('OK');
          return;
        }
        if (fetched.status !== 'ok') {
          logger.error(`Transient failure fetching PayMongo session ${sessionId}`);
          res.status(500).send('Retry');
          return;
        }
        const session = fetched.session;
        if (!hasFailedPayment(session.payments)) {
          logger.warn(`Webhook payment.failed for ${sessionId} failed API verification — ignored`);
          res.status(200).send('OK');
          return;
        }
        const docId = resolveOrderDocId(session.attributes);
        if (docId) {
          const { updated, paymentStatus } = await markOrderPaymentFailed(
            getFirestore().collection('orders').doc(docId),
            sessionId,
          );
          if (updated) {
            logger.info(`Order ${docId} payment failed`);
          } else {
            logger.info(`Ignored payment failure for order ${docId}: order is ${paymentStatus}, event session ${sessionId}`);
          }
        }
      }

      res.status(200).send('OK');
    } catch (error: any) {
      logger.error('Webhook handler error:', error);
      res.status(500).send('Retry');
    }
  }
);
