// Manual order fees, priced by staff: a delivery fee the rider agreed on, a
// lunch box, packaging. The rules live here so the kitchen board and the POS
// checkout validate the same way the `updateOrderFees` callable does.
import { formatPeso } from './format.ts';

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

/**
 * Whole pesos from what staff typed: `'50'`, `'₱50'`, `' 50 '` and `'50.00'` all
 * read as 50. A fractional peso amount (`'5.50'`) is rejected rather than
 * rounded, because a fee is never charged in centavos.
 */
export function parseFeeAmount(v: string): number | null {
  // A grouped number ("1,000") is a thousands separator, not a fraction; a
  // short group ("50,00") stays a decimal comma for staff who type it that way.
  const m = /^\s*₱?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:[.,](\d+))?\s*$/.exec(v);
  if (!m) return null;
  const whole = Number((m[1] ?? '').replace(/,/g, ''));
  // '.00' is how people write a whole amount; anything else is a fraction.
  if ((m[2] ?? '').split('').some((d) => d !== '0')) return null;
  return Number.isSafeInteger(whole) && whole > 0 ? whole : null;
}

/** Keeps the amount field to `digits[.digits]`, so a typed decimal is never glued into the whole part. */
export function sanitizeFeeAmountInput(v: string): string {
  const raw = v.replace(/[^\d.,]/g, '');
  // Preserve grouped thousands while the staffer types "1,000".
  const grouped = /^(\d{1,3}(?:,\d{3})+)(?:\.(\d{0,2}))?$/.exec(raw);
  if (grouped) return `${grouped[1]}${grouped[2] !== undefined ? `.${grouped[2]}` : ''}`;
  const sep = raw.search(/[.,]/);
  if (sep === -1) return raw.slice(0, 5);
  const whole = raw.slice(0, sep).slice(0, 5);
  const fraction = raw.slice(sep + 1).replace(/[.,]/g, '').slice(0, 2);
  return `${whole}${raw[sep]}${fraction}`;
}

export const peso = (n: number): string => formatPeso(n);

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

/** Drops malformed lines and lines that would exceed the total-fees cap instead of failing the whole order. */
export function normalizeFeeList(raw: unknown): OrderFee[] {
  if (!Array.isArray(raw)) return [];
  const out: OrderFee[] = [];
  let runningTotal = 0;
  for (const entry of raw) {
    if (out.length >= MAX_FEE_LINES) break;
    if (!isOrderFee(entry)) continue;
    if (runningTotal + entry.amount > MAX_FEES_TOTAL) continue;
    runningTotal += entry.amount;
    out.push({ label: cleanFeeLabel(entry.label), amount: entry.amount });
  }
  return out;
}
