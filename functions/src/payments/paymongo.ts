import { getFirestore, DocumentReference, Timestamp } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import { paymongoSecret } from '../secrets';
import { ALNUM_DOC_ID } from '../util/security';
import { KDS_COLLECTION, buildKdsMirrorWrite, isOrderVisibleInKds } from '../orders/kds';
import { matchesIdempotentOrderDocId } from '../orders/idempotency';
import { verifyStatusToken } from '../orders/order_status';
import { invalidateMissingStatusCount } from './payment_exceptions';
import { feesTotalOf, normalizeStoredFees } from '../orders/fees';

export interface VerifiedCheckoutSession {
  payments: any[];
  attributes: Record<string, any>;
}

/** Firestore doc ids are alphanumeric; the legacy display number may hold '-' too. */
const LEGACY_DOC_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Extracts the target Firestore order doc ID from PayMongo session attributes. */
export function resolveOrderDocId(attrs: any): string | null {
  const fromMeta = attrs?.metadata?.order_doc_id;
  if (typeof fromMeta === 'string' && ALNUM_DOC_ID.test(fromMeta)) return fromMeta;
  const fromRef = attrs?.reference_number;
  if (typeof fromRef === 'string' && LEGACY_DOC_ID.test(fromRef)) return fromRef;
  return null;
}

/** Returns true only when the order is bound to the exact checkout session id. */
export function hasMatchingCheckoutSession(
  orderData: Record<string, any> | undefined,
  sessionId: string,
): boolean {
  if (!sessionId) return false;
  const bound = typeof orderData?.checkoutSessionId === 'string'
    ? orderData.checkoutSessionId.trim()
    : '';
  if (bound.length > 0 && bound === sessionId) return true;
  // The first session is the one the customer is most likely to pay on. Keep it
  // valid even after the bounded recent-session list has rotated past it.
  const initial = typeof orderData?.initialCheckoutSessionId === 'string'
    ? orderData.initialCheckoutSessionId.trim()
    : '';
  if (initial.length > 0 && initial === sessionId) return true;
  const list = orderData?.checkoutSessionIds;
  return Array.isArray(list) && list.some((id) => typeof id === 'string' && id.trim() === sessionId);
}

/**
 * Requires an order proof the holder obtained from `placeOrder` or a staff
 * session. Anonymous proof, strongest first (P2-3):
 *  1. the 192-bit `statusToken` minted at placement and carried only on the
 *     customer's receipt — constant-time compared (same discipline as
 *     `getOrderStatus`);
 *  2. the idempotency-key proof (only the placing client generates it);
 *  3. the printed display number — accepted only for legacy orders that
 *     predate stored `statusToken`s, which could never present (1).
 * Accepting the display number for token-bearing orders let anyone holding
 * both the doc id (less secret than it looks: localStorage, PayMongo
 * metadata) and the number printed on receipts/KDS/Telegram mint checkout
 * sessions for someone else's unpaid order.
 */
export function requireOrderAccess(
  role: unknown,
  hasAuth: boolean,
  orderDocId: string,
  orderData: Record<string, any>,
  proof: { orderId?: unknown; idempotencyKey?: unknown; statusToken?: unknown },
): void {
  if (hasAuth && (role === 'staff' || role === 'admin')) return;
  const storedToken = typeof orderData.statusToken === 'string' ? orderData.statusToken : '';
  if (storedToken.length > 0) {
    if (verifyStatusToken(storedToken, proof.statusToken)) return;
  } else if (typeof proof.orderId === 'string' && proof.orderId.length > 0 && proof.orderId === orderData.orderId) {
    return;
  }
  if (matchesIdempotentOrderDocId(orderDocId, proof.idempotencyKey)) {
    return;
  }
  throw new HttpsError('permission-denied', 'Order reference mismatch');
}

export function paymongoAuthHeader(requireConfigured = false): string {
  const key = paymongoSecret.value().trim();
  if (requireConfigured && !key) {
    throw new HttpsError('internal', 'Payment service not configured');
  }
  return Buffer.from(`${key}:`).toString('base64');
}

export async function requireOrderDoc(orderDocId: string): Promise<{
  orderRef: DocumentReference;
  orderData: Record<string, any>;
}> {
  if (!ALNUM_DOC_ID.test(orderDocId)) {
    throw new HttpsError('invalid-argument', 'Invalid order reference');
  }
  const orderRef = getFirestore().collection('orders').doc(orderDocId);
  const snap = await orderRef.get();
  if (!snap.exists) {
    throw new HttpsError('not-found', 'Order not found');
  }
  return { orderRef, orderData: snap.data()! };
}

/**
 * True when `sessionId` is the checkout session the customer is currently on.
 * Retries (and PayMongo webhook redeliveries) can report a failure for a session
 * the kiosk has already replaced, so "it is in the history" is not enough.
 */
export function isLiveCheckoutSession(
  orderData: Record<string, any> | undefined,
  sessionId: string,
): boolean {
  if (!sessionId) return false;
  const current = typeof orderData?.checkoutSessionId === 'string'
    ? orderData.checkoutSessionId.trim()
    : '';
  // A primary id is the session the kiosk last handed to the customer.
  if (current.length > 0) return current === sessionId;
  // Legacy orders (and the window before a session is stored) carry no primary
  // id, so fall back to the bounded session history.
  return hasMatchingCheckoutSession(orderData, sessionId);
}

/**
 * Whether a `payment.failed` event for `sessionId` may mark the order failed.
 * A superseded session's late failure must not flip a live checkout to
 * PAYMENT_FAILED, and a payment that already resolved (paid, or expired by the
 * sweep) keeps its terminal status. An empty session id fails closed.
 */
export function shouldMarkPaymentFailed(
  orderData: Record<string, any> | undefined,
  sessionId: string,
): boolean {
  if (!orderData) return false;
  const status = String(orderData.paymentStatus || '');
  if (status === 'PAID' || status === 'PAYMENT_EXPIRED') return false;
  return isLiveCheckoutSession(orderData, sessionId);
}

export async function markOrderPaymentFailed(
  orderRef: DocumentReference,
  expectedSessionId: string,
): Promise<{ updated: boolean; paymentStatus: string }> {
  let updated = false;
  let observed = '';
  await getFirestore().runTransaction(async (tx) => {
    // Firestore re-runs this callback on contention; every attempt must answer
    // for the document it just read, not for an attempt that lost the race.
    updated = false;
    observed = '';
    const snap = await tx.get(orderRef);
    if (!snap.exists) {
      observed = 'missing';
      return;
    }
    const data = snap.data()!;
    observed = String(data.paymentStatus || 'AWAITING_PAYMENT');
    if (!shouldMarkPaymentFailed(data, expectedSessionId)) return;
    updated = true;
    tx.update(orderRef, { paymentStatus: 'PAYMENT_FAILED' });
  });
  // The caller reports what the order actually holds: a concurrent payment or a
  // superseded session leaves the status alone, and the kiosk must see that.
  return { updated, paymentStatus: updated ? 'PAYMENT_FAILED' : observed || 'AWAITING_PAYMENT' };
}

export type CheckoutSessionFetchResult =
  | { status: 'ok'; session: VerifiedCheckoutSession }
  | { status: 'not_found' }
  | { status: 'auth_error' }
  | { status: 'transient_error' };

/**
 * Fetches the authoritative checkout session from PayMongo, distinguishing
 * permanent 400/404 responses from transient 429/5xx/network errors.
 * 401/403 (rotated/revoked PAYMONGO_SECRET_KEY) is permanent config rot,
 * surfaced as `auth_error` so the webhook can record a reconciliation
 * entry and ack instead of bouncing 500 forever (P2-4).
 */
export async function fetchCheckoutSessionDetailed(
  sessionId: string,
  auth: string,
): Promise<CheckoutSessionFetchResult> {
  try {
    const res = await fetch(`https://api.paymongo.com/v2/checkout_sessions/${encodeURIComponent(sessionId)}`, {
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      logger.warn(`PayMongo checkout session fetch failed (HTTP ${res.status})`, { sessionId, status: res.status });
      if (res.status === 400 || res.status === 404) return { status: 'not_found' };
      if (res.status === 401 || res.status === 403) return { status: 'auth_error' };
      return { status: 'transient_error' };
    }
    const json: any = await res.json();
    const attributes = (json?.data?.attributes && typeof json.data.attributes === 'object')
      ? json.data.attributes
      : {};
    const payments = Array.isArray(attributes.payments) ? attributes.payments : [];
    return { status: 'ok', session: { payments, attributes } };
  } catch (err: any) {
    logger.warn('PayMongo checkout session fetch threw an error', {
      sessionId,
      errorName: err?.name || 'Error',
      errorMessage: String(err?.message || err).slice(0, 200),
    });
    return { status: 'transient_error' };
  }
}

/**
 * Determines whether a cached PayMongo checkout session is still usable for
 * redirecting a shopper. Expired, not-found, failed, or already-paid sessions
 * must not be blindly returned from cache; transient lookup errors fall back
 * to reusing the cached URL so a brief GET hiccup does not break checkout.
 */
export function isCheckoutSessionReusable(result: CheckoutSessionFetchResult): boolean {
  if (result.status === 'not_found') return false;
  if (result.status === 'auth_error') return false;
  if (result.status === 'transient_error') return true;
  const sessionStatus = String(result.session.attributes?.status || '').toLowerCase();
  if (sessionStatus === 'expired') return false;
  if (hasPaidPayment(result.session.payments) || hasFailedPayment(result.session.payments)) return false;
  return true;
}

/** PayMongo checkout session statuses derived from session payments. */
export async function fetchSessionPayments(sessionId: string, auth: string): Promise<any[] | null> {
  const result = await fetchCheckoutSessionDetailed(sessionId, auth);
  return result.status === 'ok' ? result.session.payments : null;
}

export function hasPaidPayment(payments: any[] | null): boolean {
  return !!payments?.some((p: any) => p?.attributes?.status === 'paid');
}

export function hasFailedPayment(payments: any[] | null): boolean {
  return !!payments && !hasPaidPayment(payments) &&
    payments.some((p: any) => p?.attributes?.status === 'failed');
}

export function firstPaymentId(payments: any[] | null): string {
  const paid = payments?.find((p: any) => p?.attributes?.status === 'paid');
  return String(paid?.id || payments?.[0]?.id || '');
}

/**
 * Returns the integer PHP amount in centavos of the paid PayMongo payment, or
 * null if absent/invalid. Currency must be present and PHP: an empty/missing
 * currency is a malformed payment payload, not a PHP payment, so settlement
 * refuses it (fail-safe toward the exception queue).
 */
export function paidPaymentAmountCentavos(payments: any[] | null): number | null {
  const paid = payments?.find((p: any) => p?.attributes?.status === 'paid');
  const currency = paid?.attributes?.currency;
  const normalizedCurrency = String(currency ?? '').trim().toUpperCase();
  if (normalizedCurrency !== 'PHP') return null;
  const amt = paid?.attributes?.amount;
  return typeof amt === 'number' && Number.isInteger(amt) && amt > 0 ? amt : null;
}

/**
 * Diagnostic for the `paidPaymentAmountCentavos(...) === null` branch: tells a
 * currency-rejected payment (integer amount present, currency missing/non-PHP)
 * apart from a truly amount-less one, so the recorded exception reason can
 * name the actual failure and still surface the paid amount to staff.
 */
export function paidPaymentRejectionDetail(
  payments: any[] | null,
): { kind: 'currency'; currency: string; amountCentavos: number | null } | { kind: 'no-amount' } {
  const paid = payments?.find((p: any) => p?.attributes?.status === 'paid');
  if (!paid) return { kind: 'no-amount' };
  const currency = String(paid?.attributes?.currency ?? '').trim().toUpperCase();
  if (currency !== 'PHP') {
    const amt = paid?.attributes?.amount;
    return {
      kind: 'currency',
      currency: currency || '(missing)',
      amountCentavos: typeof amt === 'number' && Number.isInteger(amt) && amt > 0 ? amt : null,
    };
  }
  return { kind: 'no-amount' };
}

/** Returns true only when a paid payment matches the expected PHP order total in centavos. */
export function hasPaidPaymentForAmount(
  payments: any[] | null,
  expectedAmountPhp: number,
): boolean {
  if (!Number.isFinite(expectedAmountPhp) || expectedAmountPhp <= 0) return false;
  const expectedCentavos = Math.round(expectedAmountPhp * 100);
  const paidCentavos = paidPaymentAmountCentavos(payments);
  return paidCentavos !== null && paidCentavos === expectedCentavos;
}

export const PAYMENT_EXCEPTIONS_COLLECTION = 'paymentExceptions';
/** Every sighting refreshes expireAt; TTL deletion needs the fieldOverride deploy in docs/DEPLOYMENT_STATE.md §8. */
export const PAYMENT_EXCEPTION_TTL_MS = 180 * 24 * 60 * 60 * 1000;

/** The doc id `recordPaymentException` derives from a session id. */
export function paymentExceptionDocId(sessionId: string): string {
  return String(sessionId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || 'unknown';
}

/**
 * Moves one OPEN exception to RESOLVED. RESOLVED is terminal (the writer
 * preserves any non-OPEN status), so a webhook redelivery after the resolve
 * lands cannot reopen it. Runs only from the staff callable; the writer is
 * the only other place that touches these docs.
 */
export async function resolveException(
  db: Pick<FirebaseFirestore.Firestore, 'collection'> & { runTransaction?: FirebaseFirestore.Firestore['runTransaction'] },
  sessionId: string,
  uid: string,
): Promise<{ status: 'resolved' | 'not-found' | 'already-resolved' | 'missing-session' }> {
  if (!sessionId) return { status: 'missing-session' };
  if (typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') {
    return { status: 'not-found' };
  }
  const ref = db.collection(PAYMENT_EXCEPTIONS_COLLECTION).doc(paymentExceptionDocId(sessionId));
  const nowIso = new Date().toISOString();
  // A resolve changes the OPEN population the memoized count scan reports
  // (in particular a legacy missing-status row becoming RESOLVED), so drop
  // the cached scan right away instead of letting it linger until TTL.
  const outcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { status: 'not-found' as const };
    const prior = String(snap.data()?.status || 'OPEN').toUpperCase();
    if (prior !== 'OPEN') return { status: 'already-resolved' as const };
    // The writer's expireAt stays: the resolved record expires on the same
    // 180-day clock as every sighting, so no new TTL collection is needed.
    tx.set(ref, {
      status: 'RESOLVED',
      resolvedBy: String(uid).slice(0, 128),
      resolvedAt: nowIso,
    }, { merge: true });
    return { status: 'resolved' as const };
  });
  if (outcome.status === 'resolved') invalidateMissingStatusCount(db);
  return outcome;
}

export interface PaymentExceptionRecord {
  sessionId: string;
  paymentId?: string;
  orderDocId?: string;
  referenceNumber?: string;
  paidCentavos?: number | null;
  expectedCentavos?: number | null;
  reason: string;
  source: 'webhook' | 'verify_callable' | 'checkout_reuse';
}

/**
 * Persists a verified paid PayMongo session that could not be attached to an
 * order so staff/ops have a durable reconciliation queue instead of a log-only drop.
 */
export async function recordPaymentException(
  db: Pick<FirebaseFirestore.Firestore, 'collection'> & { runTransaction?: FirebaseFirestore.Firestore['runTransaction'] },
  entry: PaymentExceptionRecord,
): Promise<void> {
  if (typeof db.collection !== 'function') return;
  const ref = db.collection(PAYMENT_EXCEPTIONS_COLLECTION).doc(paymentExceptionDocId(entry.sessionId));
  const nowIso = new Date().toISOString();
  const record: Record<string, unknown> = {
    sessionId: entry.sessionId,
    paymentId: entry.paymentId ? String(entry.paymentId).slice(0, 128) : '',
    orderDocId: entry.orderDocId ? String(entry.orderDocId).slice(0, 128) : '',
    referenceNumber: entry.referenceNumber ? String(entry.referenceNumber).slice(0, 128) : '',
    paidCentavos: entry.paidCentavos ?? null,
    expectedCentavos: entry.expectedCentavos ?? null,
    reason: String(entry.reason).slice(0, 300),
    source: entry.source,
    lastSeenAt: nowIso,
    expireAt: Timestamp.fromMillis(Date.now() + PAYMENT_EXCEPTION_TTL_MS),
  };
  // A resolved exception is terminal: a webhook redelivery or a repeated verify
  // poll must not flip it back to OPEN and make reconciled money look outstanding.
  // Read-modify-write inside a transaction so a concurrent RESOLVE landing
  // between the read and the write cannot be overwritten by a stale snapshot.
  // A failed in-transaction read must NOT blind-stamp `status: 'OPEN'`: the
  // merge write would overwrite a stored RESOLVED that landed after the
  // failed read (review rounds 1-2, D4/D6) — AND it must not write no status
  // either: every status-less row forces the OPEN count's bounded
  // missing-status scan (payment_exceptions.ts) until the one-time backfill
  // stamps it, so a status-less write keeps the scan alive forever (audit
  // P-2). Throw to abort the transaction instead: the exception propagates
  // to the caller, whose webhook path returns 500 so PayMongo redelivers
  // (and a verify poll re-runs settlement), and the redelivery re-reads
  // cleanly and writes a stamped row. Every row this writer commits
  // therefore carries a status, so the missing-status population can only
  // shrink and the count scan becomes retireable once the backfill verifies
  // clean (DEPLOYMENT_STATE §8 A3). The non-transaction fake path below
  // keeps the same invariants.
  const withStatus = (priorStatus: string): Record<string, unknown> =>
    (priorStatus && priorStatus !== 'OPEN') ? record : { ...record, status: 'OPEN' };
  const abortOnReadFailure = (readFailed: boolean): void => {
    if (readFailed) throw new Error('paymentExceptions read failed inside transaction; aborting for retry');
  };
  if (typeof db.runTransaction === 'function') {
    await db.runTransaction(async (tx) => {
      let priorStatus = '';
      let readFailed = false;
      try {
        const existing = await tx.get(ref);
        priorStatus = existing?.exists ? String(existing.data()?.status || '') : '';
      } catch {
        readFailed = true;
      }
      abortOnReadFailure(readFailed);
      tx.set(ref, withStatus(priorStatus), { merge: true });
    });
    // A new (or re-seen) exception changes the population the memoized
    // count scan reports, so drop the cached scan now.
    invalidateMissingStatusCount(db);
    return;
  }
  // Minimal fakes without runTransaction keep the previous direct write path.
  // A failed read retries the read once (outside a transaction there is no
  // redelivery to rely on): it then either resolves the prior status — so a
  // stored RESOLVED keeps its status and is never resurrected — or, on a
  // second failure (a fake that cannot read at all), stamps OPEN on a
  // never-read row. Either way the committed row carries a status (audit
  // P-2): leaving it absent would keep the count's missing-status scan
  // alive indefinitely.
  const existing = await ref.get().catch(() => null);
  let priorStatus = existing?.exists ? String(existing.data()?.status || '') : '';
  if (existing === null) {
    const retried = await ref.get().catch(() => null);
    if (retried?.exists) priorStatus = String(retried.data()?.status || '');
  }
  await ref.set(withStatus(priorStatus), { merge: true });
  invalidateMissingStatusCount(db);
}

/**
 * Expected PayMongo checkout total in PHP: prefers verifiedTotal (food-only).
 * PayMongo only ever charges the food-only total, while totalAmount includes
 * staff fees, so a fee-carrying legacy order without verifiedTotal derives
 * its food-only expectation as totalAmount minus the stored fees instead of
 * settling money against the fee-inclusive total (which would mis-queue as
 * amount_mismatch). A fee-free order falls back to totalAmount unchanged.
 */
export function expectedPaidAmountPhp(orderData: Record<string, any>): number {
  const verified = Number(orderData.verifiedTotal);
  if (Number.isFinite(verified) && verified > 0) return verified;
  const totalAmount = Number(orderData.totalAmount);
  const feesTotal = feesTotalOf(normalizeStoredFees(orderData.fees));
  if (feesTotal > 0 && Number.isFinite(totalAmount)) {
    const foodOnly = totalAmount - feesTotal;
    if (foodOnly > 0) return foodOnly;
  }
  return totalAmount;
}

/**
 * Atomically transitions an order to PAID once so webhook and client polling
 * cannot double-transition. Telegram confirmation and refund-review alerts are
 * emitted durably by `onOrderWritten` (`retry: true`).
 */
export async function markOrderPaidOnce(
  orderRef: DocumentReference,
  paymentId: string,
  _fallbackOrderLabel = '',
  expectedSessionId?: string,
  paidAmountCentavos?: number,
  opts?: {
    onRefusal?: (info: { reason: string; expectedCentavos?: number }) => void;
    /** Callers that already API-fetched the session and resolved the order
     * from its server-set metadata may skip the bounded-list check. */
    bindingsVerified?: boolean;
  },
): Promise<{ transitioned: boolean; alreadyPaid: boolean }> {
  const db = getFirestore();
  let refusalInfo: { reason: string; expectedCentavos?: number } | null = null;

  const outcome = await db.runTransaction(async (tx) => {
    refusalInfo = null;
    const snap = await tx.get(orderRef);
    if (!snap.exists) {
      // A verified payment whose order reference resolves to nothing is the one
      // rejection this function used to make silently.
      logger.warn(`Refusing to mark order ${orderRef.id} PAID: order document does not exist`);
      refusalInfo = { reason: 'order_not_found' };
      return { transitioned: false, alreadyPaid: false };
    }
    const data = snap.data()!;
    if (data.paymentStatus === 'PAID') {
      // A different paid payment for an already-paid order is a double charge,
      // not a redelivery: refuse it so settlement records a reconciliation entry
      // instead of silently swallowing the second payment.
      const storedPaymentId = typeof data.paymongoPaymentId === 'string' ? data.paymongoPaymentId : '';
      if (paymentId && storedPaymentId && paymentId !== storedPaymentId) {
        logger.warn(
          `Refusing to mark order ${orderRef.id} PAID again: stored payment ${storedPaymentId}, incoming ${paymentId}`,
        );
        refusalInfo = { reason: `duplicate_payment (stored=${storedPaymentId}, incoming=${paymentId})` };
        return { transitioned: false, alreadyPaid: false };
      }
      return { transitioned: false, alreadyPaid: true };
    }
    if (expectedSessionId && !opts?.bindingsVerified && !hasMatchingCheckoutSession(data, expectedSessionId)) {
      logger.warn(`Refusing to mark order ${orderRef.id} PAID: checkout session mismatch`);
      refusalInfo = { reason: 'session_mismatch' };
      return { transitioned: false, alreadyPaid: false };
    }
    if (paidAmountCentavos !== undefined) {
      const expectedCentavos = Math.round(expectedPaidAmountPhp(data) * 100);
      if (!Number.isFinite(expectedCentavos) || expectedCentavos <= 0 || paidAmountCentavos !== expectedCentavos) {
        logger.warn(
          `Refusing to mark order ${orderRef.id} PAID: amount mismatch (paid=${paidAmountCentavos}, expected=${expectedCentavos})`,
        );
        refusalInfo = {
          reason: `amount_mismatch (paid=${paidAmountCentavos}, expected=${expectedCentavos})`,
          expectedCentavos: Number.isFinite(expectedCentavos) ? expectedCentavos : undefined,
        };
        return { transitioned: false, alreadyPaid: false };
      }
    }
    const paidFields: Record<string, any> = {
      paymentStatus: 'PAID',
      paymongoPaymentId: String(paymentId).slice(0, 128),
      paidAt: new Date().toISOString(),
    };
    if (data.status === 'Cancelled') {
      paidFields.paidAfterCancel = true;
    }
    tx.set(orderRef, paidFields, { merge: true });
    const merged = { ...data, ...paidFields };
    if (typeof db.collection === 'function' && isOrderVisibleInKds(merged)) {
      tx.set(
        db.collection(KDS_COLLECTION).doc(orderRef.id),
        buildKdsMirrorWrite(orderRef.id, merged, Date.now()),
      );
    }
    return { transitioned: true, alreadyPaid: false };
  });
  if (refusalInfo && opts?.onRefusal) {
    opts.onRefusal(refusalInfo);
  }
  return outcome;
}
