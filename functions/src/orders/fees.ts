import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { requireStaffAsync, validDocId, enforceFixedWindowRateLimit, stripLoneSurrogates } from '../util/security';
import { finiteNumber } from '../util';
import { KDS_COLLECTION, buildKdsMirrorWrite, isOrderVisibleInKds } from './kds';

/**
 * Extra charges a staff member puts on an order: a delivery fee the rider
 * agreed on, a lunch box, packaging. They are priced by hand, so the label is
 * free text and the amount is a whole peso value; the order total is always
 * rebuilt from the stored items plus these fees, never from the request.
 */
export interface OrderFee {
  label: string;
  amount: number;
}

export const MAX_FEE_LINES = 8;
export const MAX_FEE_LABEL = 40;
export const MAX_FEE_AMOUNT = 20_000;
export const MAX_FEES_TOTAL = 50_000;
/** Firestore rejects a document at 1 MiB; the total cap keeps a fee edit far below it. */
export const MAX_ORDER_TOTAL = 1_000_000;

const collapse = (s: string): string => s.trim().replace(/\s+/g, ' ');

/**
 * Validates the fee list a client sent and returns it in canonical shape.
 * Absent or null means "no fees"; anything malformed is rejected outright so a
 * half-parsed list can never silently re-price an order.
 */
export function normalizeFees(raw: unknown): OrderFee[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new HttpsError('invalid-argument', 'fees must be a list');
  }
  if (raw.length > MAX_FEE_LINES) {
    throw new HttpsError('invalid-argument', `An order can have at most ${MAX_FEE_LINES} fees`);
  }
  const fees: OrderFee[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      throw new HttpsError('invalid-argument', 'Each fee must be an object');
    }
    const e = entry as Record<string, unknown>;
    const label = typeof e.label === 'string' ? stripLoneSurrogates(collapse(e.label)) : '';
    if (label.length === 0) {
      throw new HttpsError('invalid-argument', 'Each fee needs a name');
    }
    if (label.length > MAX_FEE_LABEL) {
      throw new HttpsError('invalid-argument', `A fee name can be at most ${MAX_FEE_LABEL} characters`);
    }
    const amount = typeof e.amount === 'number' ? e.amount : Number(e.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_FEE_AMOUNT) {
      throw new HttpsError(
        'invalid-argument',
        `A fee must be a whole peso amount between 1 and ${MAX_FEE_AMOUNT}`,
      );
    }
    fees.push({ label, amount });
  }
  const total = feesTotalOf(fees);
  if (total > MAX_FEES_TOTAL) {
    throw new HttpsError('invalid-argument', `Fees can total at most ${MAX_FEES_TOTAL}`);
  }
  return fees;
}

/** Rejects an order whose rebuilt total exceeds the shared ceiling. */
export function assertOrderTotalWithinCeiling(totalAmount: number): void {
  if (totalAmount > MAX_ORDER_TOTAL) {
    throw new HttpsError('invalid-argument', 'Order total is too large');
  }
}

export function feesTotalOf(fees: readonly OrderFee[]): number {
  return fees.reduce((sum, fee) => sum + fee.amount, 0);
}

/** Re-prices the stored items, the only item prices the server trusts. */
export function itemsTotalOf(items: unknown): number {
  if (!Array.isArray(items)) return 0;
  let total = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const i = item as Record<string, unknown>;
    const price = finiteNumber(i.price);
    // Mirror every other reader (daily_stats, send_notification, kds qtyOf):
    // a legacy/hand-edited line with a missing or non-positive quantity counts
    // as 1, it does not vanish from the fee-rebuilt total.
    const rawQty = finiteNumber(i.quantity || i.qty);
    const qty = rawQty > 0 ? rawQty : 1;
    if (price > 0) total += price * qty;
  }
  return Math.round(total);
}

export interface FeeTotals {
  itemsTotal: number;
  feesTotal: number;
  totalAmount: number;
}

export function orderTotals(items: unknown, fees: readonly OrderFee[]): FeeTotals {
  const itemsTotal = itemsTotalOf(items);
  const feesTotal = feesTotalOf(fees);
  return { itemsTotal, feesTotal, totalAmount: itemsTotal + feesTotal };
}

/** True when two fee lists carry the same lines in the same order. */
export function sameFees(a: readonly OrderFee[], b: readonly OrderFee[]): boolean {
  return a.length === b.length && a.every((fee, i) => fee.label === b[i].label && fee.amount === b[i].amount);
}

export interface FeeChangeOutcome {
  changed: boolean;
  totals: FeeTotals;
}

/**
 * Replaces an order's fees inside one transaction and answers for the document
 * it actually read, so the response and the kitchen mirror never disagree.
 */
export async function applyOrderFees(
  db: Pick<FirebaseFirestore.Firestore, 'runTransaction'>,
  orderRef: FirebaseFirestore.DocumentReference,
  fees: readonly OrderFee[],
  updatedBy: string,
  mirrorRef?: FirebaseFirestore.DocumentReference,
): Promise<FeeChangeOutcome> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) {
      throw new HttpsError('not-found', 'Order not found');
    }
    const current = snap.data() ?? {};
    if (String(current.status ?? '') === 'Cancelled') {
      throw new HttpsError('failed-precondition', 'Cannot change the fees of a cancelled order');
    }
    if (String(current.status ?? '') === 'Completed') {
      throw new HttpsError('failed-precondition', 'Cannot change the fees of a completed order');
    }
    if (
      String(current.paymentMethod ?? '').toLowerCase() === 'gcash' &&
      String(current.paymentStatus ?? '') !== 'PAID'
    ) {
      throw new HttpsError(
        'failed-precondition',
        'Cannot change fees on an unpaid GCash order until payment finishes',
      );
    }
    const totals = orderTotals(current.items, fees);
    assertOrderTotalWithinCeiling(totals.totalAmount);
    const previous = normalizeStoredFees(current.fees);
    if (sameFees(previous, fees) && finiteNumber(current.totalAmount) === totals.totalAmount) {
      return { changed: false, totals };
    }
    const patch = {
      fees: fees.map((fee) => ({ ...fee })),
      feesTotal: totals.feesTotal,
      totalAmount: totals.totalAmount,
      feesUpdatedAt: Timestamp.now(),
      feesUpdatedBy: updatedBy,
    };
    tx.update(orderRef, patch);
    if (mirrorRef) {
      const merged = { ...current, ...patch };
      if (isOrderVisibleInKds(merged)) {
        tx.set(mirrorRef, buildKdsMirrorWrite(orderRef.id, merged, Date.now()));
      }
    }
    return { changed: true, totals };
  });
}

/** Stored fees are read back defensively: a hand-edited doc must not crash a fee edit. */
export function normalizeStoredFees(raw: unknown): OrderFee[] {
  if (!Array.isArray(raw)) return [];
  const fees: OrderFee[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const label = typeof e.label === 'string' ? stripLoneSurrogates(collapse(e.label)) : '';
    const amount = finiteNumber(e.amount);
    if (label && Number.isInteger(amount) && amount > 0) fees.push({ label, amount });
  }
  return fees;
}

/**
 * Sets the manual fees on one order. Staff only: the kitchen board and the POS
 * checkout are the two places that call it.
 */
// 120s: the client deadline is 150s (kds.ts) so the client outlives the server.
export const updateOrderFees = onCall({ timeoutSeconds: 120 }, async (request) => {
  // Fee edits are mutations: fail closed on an inconclusive revocation
  // check so a revoked staffer cannot charge fees during an Auth outage.
  const uid = await requireStaffAsync(request, { failClosedOnInconclusive: true });
  await enforceFixedWindowRateLimit(
    `staff:fees:${uid}`,
    60,
    5 * 60_000,
    'Too many fee changes. Please wait a few minutes before editing again.',
  );
  const orderId = validDocId(request.data?.orderId, 'orderId');
  const fees = normalizeFees(request.data?.fees);

  const db = getFirestore();
  try {
    const orderRef = db.collection('orders').doc(orderId);
    const mirrorRef = db.collection(KDS_COLLECTION).doc(orderId);
    const outcome = await applyOrderFees(db, orderRef, fees, uid, mirrorRef);
    logger.info(
      `Order ${orderId} fees ${outcome.changed ? 'updated' : 'unchanged'} (${fees.length} line(s), ₱${outcome.totals.feesTotal})`,
    );
    return {
      success: true,
      changed: outcome.changed,
      fees,
      feesTotal: outcome.totals.feesTotal,
      itemsTotal: outcome.totals.itemsTotal,
      totalAmount: outcome.totals.totalAmount,
    };
  } catch (error: any) {
    if (error instanceof HttpsError) throw error;
    logger.error(`Error updating fees for order ${orderId}:`, error);
    throw new HttpsError('internal', 'Failed to update order fees');
  }
});
