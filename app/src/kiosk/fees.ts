// Manual order fees, priced by staff: a delivery fee the rider agreed on, a
// lunch box, packaging. The rules live here so the kitchen board and the POS
// checkout validate the same way the `updateOrderFees` callable does.

export interface OrderFee {
  label: string;
  amount: number;
}

export const MAX_FEE_LINES = 8;
export const MAX_FEE_LABEL = 40;
export const MAX_FEE_AMOUNT = 20_000;
export const MAX_FEES_TOTAL = 50_000;

/** Names staff reach for most; picking one only fills the label, the amount stays theirs. */
export const FEE_PRESETS: readonly string[] = ['Delivery fee', 'Lunch box', 'Packaging', 'Utensils', 'Extra sauce'];

/** Trim and collapse the label so 'Lunch  box ' and 'Lunch box' are the same line. */
export const cleanFeeLabel = (v: string): string => v.trim().replace(/\s+/g, ' ');

export const feesTotal = (fees: readonly OrderFee[]): number => fees.reduce((sum, fee) => sum + fee.amount, 0);

/** True when both lists carry the same lines in the same order. */
export function sameFeeList(a: readonly OrderFee[], b: readonly OrderFee[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!x || !y || x.label !== y.label || x.amount !== y.amount) return false;
  }
  return true;
}

/** Digits only, so '₱50', '50.00' and ' 50 ' all read as 50. */
export function parseFeeAmount(v: string): number | null {
  const digits = v.replace(/[^\d]/g, '');
  if (!digits) return null;
  const n = Number(digits);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export const peso = (n: number): string => `₱${n}`;

/**
 * Why the rules would reject adding this fee to `existing`, or null when they
 * accept it. The message names the problem and what to type instead.
 */
export function feeRejection(label: string, amount: number | null, existing: readonly OrderFee[]): string | null {
  const name = cleanFeeLabel(label);
  if (!name) return 'Give this fee a name.';
  if (name.length > MAX_FEE_LABEL) return `Keep the name under ${MAX_FEE_LABEL} characters.`;
  if (amount === null) return 'Enter a whole peso amount.';
  if (amount < 1) return 'A fee has to be at least ₱1.';
  if (amount > MAX_FEE_AMOUNT) return `A single fee can be at most ${peso(MAX_FEE_AMOUNT)}.`;
  if (existing.length >= MAX_FEE_LINES) return `An order can hold ${MAX_FEE_LINES} fees at most.`;
  if (feesTotal(existing) + amount > MAX_FEES_TOTAL) return `Fees can total ${peso(MAX_FEES_TOTAL)} at most.`;
  return null;
}

/** Rejects anything that is not a well-formed fee, so sessionStorage and callable payloads stay clean. */
export function isOrderFee(v: unknown): v is OrderFee {
  if (!v || typeof v !== 'object') return false;
  const f = v as Partial<OrderFee>;
  return typeof f.label === 'string'
    && cleanFeeLabel(f.label).length > 0
    && cleanFeeLabel(f.label).length <= MAX_FEE_LABEL
    && typeof f.amount === 'number' && Number.isInteger(f.amount) && f.amount >= 1 && f.amount <= MAX_FEE_AMOUNT;
}

/** Drops malformed lines instead of failing the whole order. */
export function normalizeFeeList(raw: unknown): OrderFee[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(isOrderFee)
    .slice(0, MAX_FEE_LINES)
    .map((f) => ({ label: cleanFeeLabel(f.label), amount: f.amount }));
}
