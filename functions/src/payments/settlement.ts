// Deep PayMongo settlement module: owns amount verification, atomic paid
// transition, KDS mirror update, and durable exception recording behind one
// typed outcome so webhook, verify callable, and checkout reuse stay thin.
import { getFirestore, DocumentReference } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import {
  firstPaymentId,
  hasPaidPaymentForAmount,
  markOrderPaidOnce,
  paidPaymentAmountCentavos,
  recordPaymentException,
  type PaymentExceptionRecord,
} from './paymongo';

export type PaymentSettlementSource = PaymentExceptionRecord['source'];

export interface SettleVerifiedPaidSessionInput {
  orderRef: DocumentReference;
  orderDocId: string;
  sessionId: string;
  payments: any[];
  referenceNumber: string;
  source: PaymentSettlementSource;
  /** When supplied, enforces an exact centavos match before entering the transaction. */
  expectedTotalPhp?: number;
  /** Webhook and verify callers API-fetch the session and resolve the order
   * from its server-set metadata, so a session rotated out of the bounded
   * retention list still settles (the amount check stays the money guard). */
  bindingsVerified?: boolean;
}

export type PaymentSettlementOutcome =
  | { status: 'applied'; paymentId: string; paidCentavos: number }
  | { status: 'already_paid'; paymentId: string; paidCentavos: number }
  | { status: 'amount_mismatch'; paymentId: string; paidCentavos: number | null; expectedCentavos: number | null; reason: string }
  | { status: 'refused'; paymentId: string; paidCentavos: number; expectedCentavos: number | null; reason: string }
  | { status: 'invalid_amount'; paymentId: string; paidCentavos: null; reason: string };

export interface PaymentSettlementDeps {
  db?: Pick<FirebaseFirestore.Firestore, 'collection'>;
  markPaid?: typeof markOrderPaidOnce;
  recordException?: typeof recordPaymentException;
}

export async function settleVerifiedPaidSession(
  input: SettleVerifiedPaidSessionInput,
  deps: PaymentSettlementDeps = {},
): Promise<PaymentSettlementOutcome> {
  const { orderRef, orderDocId, sessionId, payments, referenceNumber, source, expectedTotalPhp, bindingsVerified } = input;
  const markPaid = deps.markPaid ?? markOrderPaidOnce;
  const recordException = deps.recordException ?? recordPaymentException;
  const resolveDb = () => deps.db ?? getFirestore();

  const paymentId = firstPaymentId(payments);
  const paidCentavos = paidPaymentAmountCentavos(payments);

  if (paidCentavos === null) {
    const reason = `for order ${orderDocId} reported no integer paid amount; it stays unpaid for review`;
    await recordException(resolveDb(), {
      sessionId,
      paymentId,
      orderDocId,
      referenceNumber,
      paidCentavos: null,
      reason,
      source,
    }).catch((err) => {
      logger.error(`Failed to persist payment exception for order ${orderDocId}`, err);
    });
    return { status: 'invalid_amount', paymentId, paidCentavos: null, reason };
  }

  if (expectedTotalPhp !== undefined && !hasPaidPaymentForAmount(payments, expectedTotalPhp)) {
    const expectedCentavos = Number.isFinite(expectedTotalPhp) ? Math.round(expectedTotalPhp * 100) : null;
    const reason = `${source}_amount_mismatch (paid=${paidCentavos}, expected=${expectedCentavos})`;
    logger.warn(`Refusing ${source} settlement for ${orderDocId}: paid amount does not match order total ${expectedTotalPhp}`);
    await recordException(resolveDb(), {
      sessionId,
      paymentId,
      orderDocId,
      referenceNumber,
      paidCentavos,
      expectedCentavos,
      reason,
      source,
    }).catch((err) => {
      logger.error(`Failed to persist payment exception for order ${orderDocId}`, err);
    });
    return { status: 'amount_mismatch', paymentId, paidCentavos, expectedCentavos, reason };
  }

  let refusal: { reason: string; expectedCentavos?: number } | null = null;
  const paidResult = await markPaid(
    orderRef,
    paymentId,
    referenceNumber,
    sessionId,
    paidCentavos,
    { onRefusal: (info) => { refusal = info; }, bindingsVerified },
  );

  if (paidResult.transitioned) {
    return { status: 'applied', paymentId, paidCentavos };
  }
  if (paidResult.alreadyPaid) {
    return { status: 'already_paid', paymentId, paidCentavos };
  }

  const refInfo = refusal as { reason: string; expectedCentavos?: number } | null;
  const reason = refInfo?.reason || 'mark_order_paid_refused';
  const expectedCentavos = refInfo?.expectedCentavos ?? null;
  await recordException(resolveDb(), {
    sessionId,
    paymentId,
    orderDocId,
    referenceNumber,
    paidCentavos,
    expectedCentavos,
    reason,
    source,
  }).catch((err) => {
    logger.error(`Failed to persist payment exception for order ${orderDocId}`, err);
  });
  return { status: 'refused', paymentId, paidCentavos, expectedCentavos, reason };
}
