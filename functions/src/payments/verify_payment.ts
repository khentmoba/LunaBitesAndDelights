import { onCall, HttpsError } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import { paymongoSecret } from '../secrets';
import { ALNUM_DOC_ID, cleanStr, clientIpFromRequest, enforceFixedWindowRateLimit, verifySessionNotRevoked } from '../util/security';
import {
  expectedPaidAmountPhp,
  paymongoAuthHeader,
  requireOrderDoc,
  fetchCheckoutSessionDetailed,
  resolveOrderDocId,
  hasPaidPayment,
  hasFailedPayment,
  markOrderPaymentFailed,
  hasMatchingCheckoutSession,
  requireOrderAccess,
} from './paymongo';
import { settleVerifiedPaidSession } from './settlement';

export { hasMatchingCheckoutSession };
export { requireOrderAccess } from './paymongo';

const VERIFY_RATE_WINDOW_MS = 5 * 60 * 1000;
const VERIFY_RATE_MAX = 60;

/**
 * Verifies a GCash/PayMongo checkout session directly against PayMongo before
 * the kiosk shows the order receipt. Prevents client-side bypass of unpaid orders.
 */
export const verifyCheckoutPayment = onCall(
  { secrets: [paymongoSecret], timeoutSeconds: 120 },
  async (request) => {
    const role = (request.auth?.token as any)?.role;
    const isStaff = !!request.auth?.uid && (role === 'staff' || role === 'admin');
    // A staff claim here buys rate-limit exemption and order-proof bypass, so
    // enforce live-session revocation exactly like requireStaffAsync (see
    // placeOrder) — a revoked token must fail closed, not coast to expiry.
    if (isStaff) await verifySessionNotRevoked(request, { failClosedOnInconclusive: true });
    // M7: no derivable IP → scope by the order doc id (mirrors order_status
    // probeRateKeyFor) instead of the shared 'unknown' bucket.
    const rawClientIp = clientIpFromRequest(request.rawRequest);
    const noIpOrderId = typeof request.data?.orderDocId === 'string' && request.data.orderDocId.trim().length > 0
      ? request.data.orderDocId.trim()
      : '';
    const clientIp = rawClientIp || (noIpOrderId ? `noip-doc:${noIpOrderId}` : 'unknown');
    if (!isStaff) {
      await enforceFixedWindowRateLimit(
        `checkout:verify:${clientIp}`,
        VERIFY_RATE_MAX,
        VERIFY_RATE_WINDOW_MS,
        'Too many verification attempts. Please wait a moment and try again.',
      );
    }

    const d = request.data || {};
    const orderDocId = cleanStr(d.orderDocId, 64, 'orderDocId');
    const sessionId = cleanStr(d.checkoutSessionId, 128, 'checkoutSessionId');

    if (!ALNUM_DOC_ID.test(orderDocId)) {
      throw new HttpsError('invalid-argument', 'Invalid order reference');
    }
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(sessionId)) {
      throw new HttpsError('invalid-argument', 'Invalid checkout session');
    }

    const { orderRef, orderData } = await requireOrderDoc(orderDocId);
    // Already-PAID short-circuit (review round 1, D3): paymentStatus is
    // server-written by settlement, so a PAID order reports PAID without
    // the session ever being re-checked (the webhook may have settled a
    // session that has since rotated out of the bounded retention list) —
    // and a shopper who paid but whose handoff proof went stale must still
    // reach the receipt instead of a permission-denied that the GCash page
    // could misread as "safe to cancel". No PII leaves here: the caller
    // already holds the doc id. Audit L1 (2026-12-13): the short-circuit
    // now still requires the order access proof when the order carries a
    // statusToken — the GCash page sends it whenever its handoff carries
    // one (the normal path: orderId + statusToken on every verify poll),
    // so a paid customer is unaffected in the common case, while a bare
    // doc-id holder can no longer learn PAID status. Trade-off (review
    // D3): a token-bearing PAID order whose handoff lost its token now
    // reads as permission-denied and falls into the cancel flow (order
    // stays PAID server-side; no money lost) — accepted, since the
    // alternative leaks PAID status to any doc-id holder. Legacy orders
    // without a token keep the display-number fallback via
    // requireOrderAccess. The access check below also gates every
    // session fetch/settle path.
    requireOrderAccess(role, !!request.auth?.uid, orderDocId, orderData, {
      orderId: d.orderId,
      idempotencyKey: d.idempotencyKey,
      statusToken: typeof d.statusToken === 'string' ? d.statusToken : undefined,
    });
    if (orderData.paymentStatus === 'PAID') {
      return { paid: true, paymentStatus: 'PAID' };
    }
    // No pre-fetch list gate: a session rotated out of the bounded list (and
    // not primary/initial) stays settleable here because the metadata check
    // after the API fetch below proves the binding authoritatively.

    const auth = paymongoAuthHeader(true);

    const fetched = await fetchCheckoutSessionDetailed(sessionId, auth);
    if (fetched.status === 'not_found') {
      // PayMongo can lag behind its own session creation (the same 400/404
      // the webhook treats as redeliver-later): a paid session may exist
      // but not be readable yet, so this is transient `unavailable`, never
      // the terminal `not-found` reserved for a missing order doc
      // (review round 1, D3).
      throw new HttpsError('unavailable', 'Checkout session not available yet. Please try again shortly.');
    }
    if (fetched.status !== 'ok') {
      throw new HttpsError('unavailable', 'Unable to verify payment status with provider');
    }
    const session = fetched.session;

    const sessionOrderDocId = resolveOrderDocId(session.attributes);
    if (sessionOrderDocId !== orderDocId) {
      logger.warn(
        `Refusing verifyCheckoutPayment for ${orderDocId}: session ${sessionId} belongs to ${sessionOrderDocId}`,
      );
      throw new HttpsError('permission-denied', 'Checkout session does not match order');
    }

    const payments = session.payments;
    if (hasPaidPayment(payments)) {
      const outcome = await settleVerifiedPaidSession({
        orderRef,
        orderDocId,
        sessionId,
        payments,
        referenceNumber: String(orderData.orderId || ''),
        source: 'verify_callable',
        expectedTotalPhp: expectedPaidAmountPhp(orderData),
        bindingsVerified: true,
      });
      if (outcome.status === 'amount_mismatch') {
        throw new HttpsError('failed-precondition', 'Paid amount does not match order total');
      }
      if (outcome.status !== 'applied' && outcome.status !== 'already_paid') {
        throw new HttpsError('failed-precondition', 'Unable to verify payment for order');
      }
      logger.info(`Order ${orderDocId} verified as PAID via callable`);
      return { paid: true, paymentStatus: 'PAID' };
    }

    if (hasFailedPayment(payments)) {
      const { paymentStatus } = await markOrderPaymentFailed(orderRef, sessionId);
      return { paid: paymentStatus === 'PAID', paymentStatus };
    }

    return { paid: false, paymentStatus: String(orderData.paymentStatus || 'AWAITING_PAYMENT') };
  },
);
