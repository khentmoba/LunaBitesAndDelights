// What one kiosk page hands the next. Each page is its own document, so these
// ride in sessionStorage.
import type { OrderItem, OrderType, PaymentMethod } from './order';
import { isOrderFee, type OrderFee } from './fees.ts';

/** The checkout form, kept while the shopper visits the map or GCash and comes back. */
export interface CheckoutDraft {
  name: string;
  phone: string;
  address: string;
  orderType: OrderType;
  paymentMethod: PaymentMethod;
  lat: number;
  lng: number;
  pinned: boolean;
  distance: number;
  /** An order already saved for GCash, reused on retry until the form or cart changes. */
  pendingDocId: string | null;
  pendingNumber: string | null;
  /** The cart lines that order was saved with. */
  pendingCart?: string;
  /** Stable idempotency key for retrying a timed-out order submission. */
  idempotencyKey?: string;
  /** Set by the GCash page when the shopper backs out without paying. */
  gcashCancelled?: boolean;
  /** Staff-added manual charges kept on the draft until the order is placed. */
  fees?: OrderFee[];
}

/** ReceiptPage's constructor arguments. */
export interface Receipt {
  orderNumber: string;
  customerName: string;
  customerAddress: string;
  customerPhone: string;
  items: OrderItem[];
  total: number;
  timeStr: string;
  isWalkIn: boolean;
  orderType: OrderType;
  /** Legacy receipts carried a Telegram flag the server never reported; accepted on read, no longer written. */
  telegramSent?: boolean;
  /** Manual charges staff put on the order, when there were any. */
  fees?: OrderFee[];
  /** Firestore document ID + scoped token for live receipt status polling. */
  docId?: string;
  statusToken?: string;
}

/** GCashCheckoutPage's constructor arguments, plus the receipt to show once paid. */
export interface PendingPayment {
  orderDocId: string;
  orderId: string;
  amount: number;
  items: OrderItem[];
  customerName: string;
  customerPhone: string;
  receipt: Receipt;
}

export const DRAFT = 'luna.checkout';
export const RECEIPT = 'luna.receipt';
export const PENDING = 'luna.pending';

export function load<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function save(key: string, value: unknown): void {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage blocked: the next page falls back to its empty state.
  }
}

function validItem(value: unknown): boolean {
  const i = value as Partial<OrderItem>;
  return Boolean(value) && typeof value === 'object'
    && typeof i.name === 'string'
    && (i.variant == null || typeof i.variant === 'string')
    && typeof i.price === 'number' && Number.isFinite(i.price)
    && typeof i.quantity === 'number' && Number.isFinite(i.quantity);
}

/** sessionStorage is user-writable and survives app updates: reject bad shapes. */
export function validReceipt(value: unknown): value is Receipt {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<Receipt>;
  return typeof r.orderNumber === 'string'
    && typeof r.customerName === 'string'
    && typeof r.customerAddress === 'string'
    && typeof r.customerPhone === 'string'
    && typeof r.timeStr === 'string'
    && typeof r.total === 'number' && Number.isFinite(r.total)
    && (r.orderType === 'Pickup' || r.orderType === 'Delivery' || r.orderType === 'Walk-In' || r.orderType === 'Others')
    && typeof r.isWalkIn === 'boolean'
    && (r.telegramSent === undefined || typeof r.telegramSent === 'boolean')
    && (r.fees === undefined || (Array.isArray(r.fees) && r.fees.every(isOrderFee)))
    && (r.docId === undefined || (typeof r.docId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(r.docId)))
    && (r.statusToken === undefined || (typeof r.statusToken === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(r.statusToken)))
    && Array.isArray(r.items)
    && r.items.every(validItem);
}

/**
 * The GCash handoff. A stale or hand-edited value would otherwise leave the
 * shopper on a page whose every action fails, so the page bounces instead.
 * The item list gets the same check as the receipt: an empty or malformed one
 * is rejected by createCheckoutSession anyway, so the shopper would only reach
 * the same dead end through RETRY.
 */
export function validPending(value: unknown): value is PendingPayment {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<PendingPayment>;
  return typeof p.orderDocId === 'string' && /^[A-Za-z0-9]{1,64}$/.test(p.orderDocId)
    && typeof p.orderId === 'string' && p.orderId.length > 0 && p.orderId.length <= 64
    && typeof p.amount === 'number' && Number.isFinite(p.amount) && p.amount > 0
    && typeof p.customerName === 'string'
    && typeof p.customerPhone === 'string'
    && Array.isArray(p.items) && p.items.length > 0 && p.items.every(validItem)
    && validReceipt(p.receipt);
}

/**
 * Decides how checkout should handle a `watchStaff` update.
 * While a submission is in flight (`loading`), staff state changes are deferred
 * so neither `isStaff` nor `loading` mutates before `placeOrder` settles.
 */
export function resolveStaffCheckoutSync(
  wasStaff: boolean,
  nextStaff: boolean,
  loading: boolean,
): 'noop' | 'apply' | 'defer' {
  if (loading) return 'defer';
  if (wasStaff === nextStaff) return 'noop';
  return 'apply';
}

/**
 * True when `lat`/`lng` are the draft's already-pinned location (within
 * float noise). The map page uses this to decide whether re-confirming the
 * pin may keep the draft's pending idempotency state: re-confirming the same
 * spot must not mint a fresh key (which would duplicate an order the server
 * may already have committed), while a genuinely moved pin is a new delivery
 * destination whose old pending state would conflict server-side anyway.
 */
export function isSamePinnedLocation(
  draft: Pick<CheckoutDraft, 'pinned' | 'lat' | 'lng'> | null | undefined,
  lat: number,
  lng: number,
): boolean {
  return Boolean(
    draft?.pinned
    && Math.abs(draft.lat - lat) <= 1e-6
    && Math.abs(draft.lng - lng) <= 1e-6,
  );
}
