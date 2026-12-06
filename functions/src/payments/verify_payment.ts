import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { paymongoSecret } from '../secrets';
import { ALNUM_DOC_ID, cleanStr, clientIpFromRequest, enforceFixedWindowRateLimit } from '../util/security';
import {
  expectedPaidAmountPhp,
  paymongoAuthHeader,
  requireOrderDoc,
  fetchCheckoutSessionDetailed,
  resolveOrderDocId,
  hasPaidPayment,
  hasPaidPaymentForAmount,
  paidPaymentAmountCentavos,
  hasFailedPayment,
  firstPaymentId,
  markOrderPaidOnce,
  markOrderPaymentFailed,
  hasMatchingCheckoutSession,
  recordPaymentException,
  requireOrderAccess,
} from './paymongo';

export { hasMatchingCheckoutSession };
export { requireOrderAccess } from './paymongo';

const VERIFY_RATE_WINDOW_MS = 5 * 60 * 1000;
const VERIFY_RATE_MAX = 60;

/**
 * Verifies a GCash/PayMongo checkout session directly against PayMongo before
 * the kiosk shows the order receipt. Prevents client-side bypass of unpaid orders.
 */
export const verifyCheckoutPayment = onCall(
  { secrets: [paymongoSecret] },
  async (request) => {
    const role = (request.auth?.token as any)?.role;
    const isStaff = !!request.auth?.uid && (role === 'staff' || role === 'admin');
    const clientIp = clientIpFromRequest(request.rawRequest) || 'unknown';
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
    requireOrderAccess(role, !!request.auth?.uid, orderDocId, orderData, {
      orderId: d.orderId,
      idempotencyKey: d.idempotencyKey,
    });
    if (orderData.paymentStatus === 'PAID') {
      return { paid: true, paymentStatus: 'PAID' };
    }
    if (!hasMatchingCheckoutSession(orderData, sessionId)) {
      throw new HttpsError('permission-denied', 'Checkout session does not match order');
    }

    const auth = paymongoAuthHeader(true);

    const fetched = await fetchCheckoutSessionDetailed(sessionId, auth);
    if (fetched.status === 'not_found') {
      throw new HttpsError('not-found', 'Checkout session not found');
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
      const expectedTotal = expectedPaidAmountPhp(orderData);
      const paymentId = firstPaymentId(payments);
      const paidCentavos = paidPaymentAmountCentavos(payments);
      if (!hasPaidPaymentForAmount(payments, expectedTotal)) {
        logger.warn(
          `Refusing verifyCheckoutPayment for ${orderDocId}: paid amount does not match order total ${expectedTotal}`,
        );
        await recordPaymentException(getFirestore(), {
          sessionId,
          paymentId,
          orderDocId,
          referenceNumber: String(orderData.orderId || ''),
          paidCentavos,
          expectedCentavos: Number.isFinite(expectedTotal) ? Math.round(expectedTotal * 100) : null,
          reason: `verify_amount_mismatch (paid=${paidCentavos}, expected=${Math.round(expectedTotal * 100)})`,
          source: 'verify_callable',
        }).catch(() => {});
        throw new HttpsError('failed-precondition', 'Paid amount does not match order total');
      }
      let refusal: { reason: string; expectedCentavos?: number } | null = null;
      const paidResult = await markOrderPaidOnce(
        orderRef,
        paymentId,
        String(orderData.orderId || ''),
        sessionId,
        paidCentavos ?? undefined,
        { onRefusal: (info) => { refusal = info; } },
      );
      if (!paidResult.transitioned && !paidResult.alreadyPaid) {
        const refInfo = refusal as { reason: string; expectedCentavos?: number } | null;
        await recordPaymentException(getFirestore(), {
          sessionId,
          paymentId,
          orderDocId,
          referenceNumber: String(orderData.orderId || ''),
          paidCentavos,
          expectedCentavos: refInfo?.expectedCentavos ?? null,
          reason: refInfo?.reason || 'mark_order_paid_refused',
          source: 'verify_callable',
        }).catch(() => {});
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
