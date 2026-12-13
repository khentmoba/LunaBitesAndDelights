// What one kiosk page hands the next. Each page is its own document, so these
// ride in web storage: the checkout draft stays in sessionStorage (a shared
// kiosk must not leak the next customer's form), while the receipt and the
// GCash pending handoff live in localStorage with a 2h expiry — a mobile
// browser killing the tab mid-flow must not lose the order number/status
// token (F9), but a shared tablet must not expose the previous customer's
// receipt + status token for a full day. They are cleared on ORDER AGAIN /
// kiosk reset like before.
import { CART_FINGERPRINT_LENGTH, STORE, sliceCodeUnits, type OrderItem, type OrderType, type PaymentMethod } from './order.ts';
import { isOrderFee, normalizeFeeList, type OrderFee } from './fees.ts';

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
  /** Short fingerprint of the cart + fees that order was saved with (`cartFingerprint`). */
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
  /** Server placement time (ms since epoch); older receipts only carry timeStr. */
  serverTimeMs?: number;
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
  /** 192-bit per-order status token minted by placeOrder; the checkout
   * callables require it (or the placing client's idempotency key) instead
   * of the printed display number (P2-3). Absent on pre-upgrade handoffs. */
  statusToken?: string;
}

export const DRAFT = 'luna.checkout';
export const RECEIPT = 'luna.receipt';
export const PENDING = 'luna.pending';

/** Keys persisted in localStorage (2h expiry) instead of sessionStorage. */
const DURABLE_KEYS = new Set<string>([RECEIPT, PENDING]);
/** Receipt/pending hand-offs outlive a tab kill, but never a shared-tablet shift. */
export const DURABLE_TTL_MS = 2 * 60 * 60 * 1000;
/**
 * How far a stored timestamp may sit ahead of the device clock (clock skew,
 * a briefly mis-set clock) before it counts as implausible. Without this a
 * future `at` (clock set back, hand-edited storage) yields a negative age
 * that never trips the TTL test — the entry would outlive its 2h intent
 * until wall-clock catches up.
 */
export const DURABLE_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

interface DurableEnvelope {
  at: number;
  value: unknown;
}

export function load<T>(key: string): T | null {
  try {
    if (DURABLE_KEYS.has(key)) {
      // Read the durable copy first. There is no legacy fallback: a
      // pre-durability sessionStorage copy carries no `at` envelope, so it
      // is dropped below instead of trusted.
      const durableRaw = localStorage.getItem(key);
      if (durableRaw) {
        const env = JSON.parse(durableRaw) as Partial<DurableEnvelope>;
        const ageMs = typeof env?.at === 'number' && Number.isFinite(env.at) ? Date.now() - env.at : NaN;
        if (!Number.isFinite(ageMs) || ageMs < -DURABLE_MAX_FUTURE_SKEW_MS || ageMs > DURABLE_TTL_MS) {
          localStorage.removeItem(key);
          return null;
        }
        return (env.value ?? null) as T | null;
      }
      const legacyRaw = sessionStorage.getItem(key);
      if (!legacyRaw) return null;
      // Legacy (pre-durability) copies carry no `at` envelope, so no age can be
      // proven. Drop the copy and read as absent rather than letting a receipt
      // written by an old build resurface indefinitely on a shared tablet — the
      // exact cross-customer leak the durable 2h TTL exists to prevent.
      sessionStorage.removeItem(key);
      return null;
    }
    const raw = sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/**
 * R1: probes whether web storage actually persists on this device. When it
 * throws (private mode, quota), `save()` no-ops silently and the receipt /
 * GCash handoffs vanish across pages while the order still exists
 * server-side — the shopper gets no confirmation screen. Checkout and
 * GCash call this once on mount and warn up front, mirroring the cart's
 * persist-failure snack (cart.ts) which the far more consequential
 * draft/receipt saves never had.
 */
export function storageWorks(): boolean {
  // D4: the durable RECEIPT/PENDING handoffs live in localStorage while the
  // draft lives in sessionStorage, so probe both — a local-blocked device
  // must warn that the receipt screen will not appear, and a
  // session-blocked-only device must not false-warn about it.
  const probe = (store: Storage | undefined): boolean => {
    // D9: an accessor that threw leaves the store undefined — that is
    // blocked storage, not a working one, so fail closed (warn).
    if (!store) return false;
    try {
      const k = 'luna.probe';
      store.setItem(k, '1');
      store.removeItem(k);
      return true;
    } catch {
      return false;
    }
  };
  let session: Storage | undefined;
  let local: Storage | undefined;
  try { session = sessionStorage; } catch { session = undefined; }
  try { local = localStorage; } catch { local = undefined; }
  return probe(session) && probe(local);
}

export function save(key: string, value: unknown): void {
  try {
    if (value === null) {
      localStorage.removeItem(key);
      sessionStorage.removeItem(key);
    } else if (DURABLE_KEYS.has(key)) {
      const env: DurableEnvelope = { at: Date.now(), value };
      localStorage.setItem(key, JSON.stringify(env));
      sessionStorage.removeItem(key);
    } else {
      sessionStorage.setItem(key, JSON.stringify(value));
    }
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

const strOr = (value: unknown, fallback: string, max: number): string =>
  typeof value === 'string' ? sliceCodeUnits(value, max) : fallback;

const numOr = (value: unknown, fallback: number, min: number, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : fallback;

/**
 * Normalizes a stored checkout draft: fields the shopper typed keep only
 * the parts that are still strings, enums fall back to their defaults and
 * coordinates outside the valid ranges lose their pin. A hand-edited or
 * legacy shape then degrades to a blank-looking draft instead of wedging
 * the map page or the checkout submit.
 */
export function normalizeDraft(raw: unknown): CheckoutDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Partial<CheckoutDraft>;
  const lat = numOr(d.lat, NaN, -90, 90);
  const lng = numOr(d.lng, NaN, -180, 180);
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lng);
  const pending = (value: unknown): string | null =>
    typeof value === 'string' && value.trim().length > 0 && value.length <= 128 ? value : null;
  const pendingDocId = pending(d.pendingDocId);
  const out: CheckoutDraft = {
    name: strOr(d.name, '', 100),
    phone: strOr(d.phone, '', 32),
    address: strOr(d.address, '', 300),
    orderType: d.orderType === 'Pickup' || d.orderType === 'Delivery' || d.orderType === 'Walk-In' || d.orderType === 'Others'
      ? d.orderType
      : 'Pickup',
    // The payment-loading status never resolves to 'Cash' from a stored enum:
    // keep the GCash choice only for a confirmed in-flight payment (a pending
    // order or a cancellation flag) so the idempotency key stays attached to
    // the still-AWAITING_PAYMENT order. A stored GCash draft with neither —
    // saved before the tile was disabled, or hand-edited — coerces to Cash,
    // so the disabled "coming soon" tile can never reach checkout (B2).
    paymentMethod: d.paymentMethod === 'GCash' && (pendingDocId !== null || d.gcashCancelled === true) ? 'GCash' : 'Cash',
    lat: hasCoords ? lat : STORE.lat,
    lng: hasCoords ? lng : STORE.lng,
    pinned: hasCoords && d.pinned === true,
    distance: numOr(d.distance, 0, 0, 500),
    pendingDocId,
    pendingNumber: pending(d.pendingNumber),
    // Only a fingerprint-length value is a usable pendingCart. Legacy drafts
    // stored the full cart JSON here (truncated at 4,096 chars); keeping one
    // would never equal the recomputed fingerprint and would mint a fresh
    // idempotency key on retry — dropping it fails closed into the same
    // mismatch path, minus the truncation-collision risk.
    ...(typeof d.pendingCart === 'string' && d.pendingCart.length === CART_FINGERPRINT_LENGTH ? { pendingCart: d.pendingCart } : {}),
    // Keep only a server-shape key (placeOrder requires
    // /^[A-Za-z0-9_-]{16,64}$/): a garbage key in a preserved draft would
    // make every submit reuse it, fail invalid-argument, and loop forever
    // (audit F3). Dropping is safe — the server never committed an order
    // under an invalid key, so the next submit just mints a fresh one.
    ...(typeof d.idempotencyKey === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(d.idempotencyKey) ? { idempotencyKey: d.idempotencyKey } : {}),
    ...(typeof d.gcashCancelled === 'boolean' ? { gcashCancelled: d.gcashCancelled } : {}),
    ...(Array.isArray(d.fees) ? { fees: normalizeFeeList(d.fees) } : {}),
  };
  return out;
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
    && (r.serverTimeMs === undefined || (typeof r.serverTimeMs === 'number' && Number.isFinite(r.serverTimeMs)))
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
    && (p.statusToken === undefined || (typeof p.statusToken === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(p.statusToken)))
    && Array.isArray(p.items) && p.items.length > 0 && p.items.every(validItem)
    && validReceipt(p.receipt);
}

/**
 * Blanks the shopper-facing fields of a stored draft while keeping its
 * submitted-state anchors (`pendingDocId`, `pendingNumber`, `pendingCart`,
 * `idempotencyKey`, plus `fees` — half of the `pendingCart` fingerprint).
 * The splash uses this at a new-customer boundary: an abandoned draft must
 * not pre-fill the next shopper (P3-3), but a submit that committed
 * server-side and lost its ack must still dedupe on retry — checkout mints
 * a fresh idempotency key only when the anchors are gone or stale, so
 * wiping them here would mint a second live order. Everything
 * customer-specific (name/phone/address, location pin, distance, order
 * type) resets to the fresh defaults; the payment method resolves through
 * `normalizeDraft`'s own rule so a GCash anchor survives intact. Fees are
 * staff-only input that `effectiveFees()` already hides from shoppers, so
 * carrying them through costs no privacy and keeps a POS retry's
 * fingerprint identical.
 * Returns null when there is no stored draft to blank.
 */
export function blankDraftForNextShopper(raw: unknown): CheckoutDraft | null {
  const draft = normalizeDraft(raw);
  if (!draft) return null;
  const blanked: CheckoutDraft = {
    name: '',
    phone: '',
    address: '',
    orderType: 'Pickup',
    paymentMethod: draft.paymentMethod,
    lat: STORE.lat,
    lng: STORE.lng,
    pinned: false,
    distance: 0,
    pendingDocId: draft.pendingDocId,
    pendingNumber: draft.pendingNumber,
    ...(draft.pendingCart !== undefined ? { pendingCart: draft.pendingCart } : {}),
    ...(draft.idempotencyKey !== undefined ? { idempotencyKey: draft.idempotencyKey } : {}),
    ...(draft.gcashCancelled !== undefined ? { gcashCancelled: draft.gcashCancelled } : {}),
    // Fees are half of the dedupe identity: cartKey() fingerprints cart +
    // effectiveFees(), so a staff POS draft that lost its ack must keep its
    // fees or the retry mismatches pendingCart and duplicates the order
    // (review D4, the staff leg of D1). It also matches checkout.astro's
    // invariant that the draft itself keeps its fees either way — fees
    // never reach shoppers because effectiveFees() is [] for non-staff.
    ...(draft.fees !== undefined ? { fees: draft.fees } : {}),
  };
  return blanked;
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
 * float noise). Retained for callers/tests that need to tell a re-confirmed
 * pin from a moved one; the map page no longer branches on it — both keep the
 * pending idempotency state because the server fingerprints fulfilment
 * corrections (including pin moves) out of the dedupe identity.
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
