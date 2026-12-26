// Deep PayMongo settlement module: owns amount verification, atomic paid
// transition, KDS mirror update, and durable exception recording behind one
// typed outcome so webhook, verify callable, and checkout reuse stay thin.
import { getFirestore, DocumentReference } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import {
  firstPaymentId,
  hasPaidPaymentForAmount,
  markOrderPaidOnce,
  paidPaymentAmountCentavos,
  paidPaymentRejectionDetail,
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

/**
 * `exceptionPersistFailed` is set when a `paymentExceptions` write failed.
 * The outcome is otherwise unchanged (the order stays unpaid for review), but
 * the caller learns the durable record is missing: the webhook answers 500 so
 * PayMongo redelivers (the writer is idempotent by session-derived doc id),
 * while the verify callable and checkout reuse keep today's log-and-continue
 * behavior because their clients retry and re-record.
 */
export type PaymentSettlementOutcomeWithPersist = PaymentSettlementOutcome & {
  exceptionPersistFailed?: boolean;
};

export interface PaymentSettlementDeps {
  db?: Pick<FirebaseFirestore.Firestore, 'collection'>;
  markPaid?: typeof markOrderPaidOnce;
  recordException?: typeof recordPaymentException;
}

export async function settleVerifiedPaidSession(
  input: SettleVerifiedPaidSessionInput,
  deps: PaymentSettlementDeps = {},
): Promise<PaymentSettlementOutcomeWithPersist> {
  const { orderRef, orderDocId, sessionId, payments, referenceNumber, source, expectedTotalPhp, bindingsVerified } = input;
  const markPaid = deps.markPaid ?? markOrderPaidOnce;
  const recordException = deps.recordException ?? recordPaymentException;
  const resolveDb = () => deps.db ?? getFirestore();

  const paymentId = firstPaymentId(payments);
  const paidCentavos = paidPaymentAmountCentavos(payments);

  // Records the durable exception, surfacing a failed write on the outcome
  // instead of swallowing it: a swallowed failure plus a 200 webhook ack
  // loses verified money with no reconciliation entry (B1).
  const recordOrFlag = async (
    entry: Parameters<typeof recordException>[1],
  ): Promise<boolean> => {
    try {
      await recordException(resolveDb(), entry);
      return false;
    } catch (err) {
      logger.error(`Failed to persist payment exception for order ${orderDocId}`, err);
      return true;
    }
  };

  if (paidCentavos === null) {
    // D3: a currency-rejected payment (integer amount present, currency
    // missing/non-PHP) must not read as "no integer paid amount" — name the
    // currency failure and keep the paid amount visible to staff.
    const detail = paidPaymentRejectionDetail(payments);
    const reason = detail.kind === 'currency'
      ? `for order ${orderDocId} reported paid amount ${detail.amountCentavos ?? 'unknown'} centavos in ${detail.currency} (not PHP); it stays unpaid for review`
      : `for order ${orderDocId} reported no integer paid amount; it stays unpaid for review`;
    const exceptionPersistFailed = await recordOrFlag({
      sessionId,
      paymentId,
      orderDocId,
      referenceNumber,
      paidCentavos: detail.kind === 'currency' ? detail.amountCentavos : null,
      reason,
      source,
    });
    return { status: 'invalid_amount', paymentId, paidCentavos: null, reason, exceptionPersistFailed };
  }

  if (expectedTotalPhp !== undefined && !hasPaidPaymentForAmount(payments, expectedTotalPhp)) {
    const expectedCentavos = Number.isFinite(expectedTotalPhp) ? Math.round(expectedTotalPhp * 100) : null;
    const reason = `${source}_amount_mismatch (paid=${paidCentavos}, expected=${expectedCentavos})`;
    logger.warn(`Refusing ${source} settlement for ${orderDocId}: paid amount does not match order total ${expectedTotalPhp}`);
    const exceptionPersistFailed = await recordOrFlag({
      sessionId,
      paymentId,
      orderDocId,
      referenceNumber,
      paidCentavos,
      expectedCentavos,
      reason,
      source,
    });
    return { status: 'amount_mismatch', paymentId, paidCentavos, expectedCentavos, reason, exceptionPersistFailed };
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
  const exceptionPersistFailed = await recordOrFlag({
    sessionId,
    paymentId,
    orderDocId,
    referenceNumber,
    paidCentavos,
    expectedCentavos,
    reason,
    source,
  });
  return { status: 'refused', paymentId, paidCentavos, expectedCentavos, reason, exceptionPersistFailed };
}
