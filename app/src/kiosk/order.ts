// Order rules and the checkout pipeline: validation, delivery details,
// formatting and placing the order. Everything above placeOrder is pure so
// Node tests can run it without a browser.
import type { CartItem } from './cart';
import { normalizeFeeList, type OrderFee } from './fees.ts';

export type OrderType = 'Pickup' | 'Delivery' | 'Walk-In' | 'Others';
export type PaymentMethod = 'Cash' | 'GCash';

export const MAX_ITEMS = 50;
export const MAX_NAME_LENGTH = 100;
export const MAX_PHONE_LENGTH = 32;

/** True only for POS-only types: staff rung them up and collected payment at the counter. */
export const isPosSale = (isStaff: boolean, orderType?: string): boolean =>
  isStaff && (orderType === 'Walk-In' || orderType === 'Others');

/** Status fields a new order may carry under firestore.rules. */
export function statusesFor(isStaff: boolean, paymentMethod: PaymentMethod, orderType?: string) {
  // Only POS-only types are prepaid at the counter; customer-facing types keep
  // the normal payment flow even on a staff-signed-in device.
  const posSale = isPosSale(isStaff, orderType);
  if (posSale) return { status: 'Pending', paymentStatus: 'PAID', entryType: 'Staff' } as const;
  return {
    status: 'Pending',
    paymentStatus: paymentMethod === 'GCash' ? 'AWAITING_PAYMENT' : 'NOT PAID',
    entryType: isStaff ? 'Staff' : 'Kiosk',
  } as const;
}

/** User-facing status copy when verifyCheckoutPayment reports an unpaid order. */
export function verifyPaymentErrorMessage(paymentStatus?: string): string {
  if (paymentStatus === 'PAYMENT_FAILED') {
    return 'Payment was declined or failed. Please try paying again.';
  }
  if (paymentStatus === 'PAYMENT_EXPIRED') {
    return 'Payment session has expired. Please go back and place a new order.';
  }
  return 'Payment has not cleared yet. Finish authorizing in the PayMongo tab, then tap again.';
}

/** A reason the rules would reject this order, or null if they accept it. */
export function rejectionFor(customerName: string, itemCount: number, customerPhone?: string): string | null {
  if (customerName.length === 0) return 'Please enter a name for this order.';
  if (customerName.length > MAX_NAME_LENGTH) {
    return `Name is too long. Please keep it under ${MAX_NAME_LENGTH} characters.`;
  }
  if (typeof customerPhone === 'string' && customerPhone.length > MAX_PHONE_LENGTH) {
    return `Phone number is too long. Please keep it under ${MAX_PHONE_LENGTH} characters.`;
  }
  if (itemCount > MAX_ITEMS) {
    return `An order can have up to ${MAX_ITEMS} different items. Please split it into two orders.`;
  }
  return null;
}

export function validateName(v: string, max = 100): string | null {
  if (v.trim().length === 0) return 'Name is required';
  if (v.trim().length > max) return 'Name too long';
  return null;
}

export interface PhoneCheck {
  status: 'empty' | 'valid' | 'invalid';
  digits: number;
  expected: number;
  error: string | null;
}

export function inspectPhone(v: string): PhoneCheck {
  const compact = v.trim().replace(/[\s-]/g, '');
  if (compact.length === 0) {
    return { status: 'empty', digits: 0, expected: 11, error: 'Phone is required' };
  }
  const digits = (compact.match(/\d/g) ?? []).length;
  const isIntl = compact.startsWith('+63') || compact.startsWith('63');
  const expected = isIntl ? 12 : 11;

  if (!/^\+?\d+$/.test(compact)) {
    return { status: 'invalid', digits, expected, error: 'Use digits only (e.g. 0917 123 4567)' };
  }

  if (isIntl) {
    const prefix = compact.startsWith('+') ? '+63' : '63';
    const rest = compact.slice(prefix.length);
    if (rest.startsWith('0')) {
      return { status: 'invalid', digits, expected: 12, error: `Drop the 0 after ${prefix} (e.g. ${prefix} 917 123 4567)` };
    }
    if (rest.length > 0 && rest[0] !== '9') {
      return { status: 'invalid', digits, expected: 12, error: 'PH mobile numbers start with 09 or +639' };
    }
    if (digits < 12) {
      const missing = 12 - digits;
      return { status: 'invalid', digits, expected: 12, error: `Missing ${missing} ${missing === 1 ? 'digit' : 'digits'} (${prefix} 9XX XXX XXXX)` };
    }
    if (digits > 12) {
      const extra = digits - 12;
      return { status: 'invalid', digits, expected: 12, error: `${extra} ${extra === 1 ? 'digit' : 'digits'} too many (${prefix} 9XX XXX XXXX)` };
    }
    return { status: 'valid', digits: 12, expected: 12, error: null };
  }

  if (compact.startsWith('0')) {
    if (compact.length >= 2 && compact[1] !== '9') {
      return { status: 'invalid', digits, expected: 11, error: 'PH mobile numbers start with 09 (e.g. 0917 123 4567)' };
    }
    if (digits < 11) {
      const missing = 11 - digits;
      return { status: 'invalid', digits, expected: 11, error: `Missing ${missing} ${missing === 1 ? 'digit' : 'digits'} (11 digits: 09XX XXX XXXX)` };
    }
    if (digits > 11) {
      const extra = digits - 11;
      return { status: 'invalid', digits, expected: 11, error: `${extra} ${extra === 1 ? 'digit' : 'digits'} too many (11 digits: 09XX XXX XXXX)` };
    }
    return { status: 'valid', digits: 11, expected: 11, error: null };
  }

  return { status: 'invalid', digits, expected, error: 'Start with 09 or +639 (e.g. 0917 123 4567)' };
}

export function validatePhone(v: string): string | null {
  return inspectPhone(v).error;
}

const two = (n: number) => String(n).padStart(2, '0');

/** Wall-clock fields in Philippine time (UTC+8, no DST). */
function pht(at: Date) {
  const d = new Date(at.getTime() + 8 * 3600_000);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() };
}

/** 'YYYY-MM-DD' in PHT. */
export function phtDateLabel(at = new Date()): string {
  const t = pht(at);
  return `${t.y}-${two(t.mo)}-${two(t.d)}`;
}

function randomSuffix(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(3);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  }
  return Array.from({ length: 3 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
}

/** 'LU-YYMMDD-HHMMSS-XXX' in PHT (3-char suffix prevents same-second collisions). */
export function orderNumberFor(at = new Date(), suffix = randomSuffix()): string {
  const t = pht(at);
  const base = `LU-${two(t.y % 100)}${two(t.mo)}${two(t.d)}-${two(t.h)}${two(t.mi)}${two(t.s)}`;
  return suffix ? `${base}-${suffix}` : base;
}

/** 'YYYY-MM-DD  HH:MM' in PHT, matching the server stamp and Telegram alerts. */
export function localStamp(at = new Date()): string {
  const t = pht(at);
  return `${t.y}-${two(t.mo)}-${two(t.d)}  ${two(t.h)}:${two(t.mi)}`;
}

/**
 * Truncate to at most `max` UTF-16 code units without splitting a surrogate
 * pair: a cut through an astral character (emoji etc.) would otherwise leave
 * a lone surrogate, which Firestore rejects as invalid UTF-8.
 */
export function sliceCodeUnits(s: string, max: number): string {
  if (s.length <= max) return s;
  let cut = max;
  const unit = s.charCodeAt(cut - 1);
  if (unit >= 0xd800 && unit <= 0xdbff) cut -= 1; // high surrogate at the cut: drop it with its pair
  return s.slice(0, cut);
}

export const STORE = { lat: 9.020509, lng: 125.517591 };
export const BASE2 = { lat: 9.121259, lng: 125.5429739 };

export function haversine(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const p = 0.017453292519943295;
  const a = 0.5 - Math.cos((lat2 - lat1) * p) / 2 + (Math.cos(lat1 * p) * Math.cos(lat2 * p) * (1 - Math.cos((lng2 - lng1) * p))) / 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
}

/** Kilometres from the nearer kitchen. */
export function deliveryDistance(lat: number, lng: number): number {
  return Math.min(haversine(STORE.lat, STORE.lng, lat, lng), haversine(BASE2.lat, BASE2.lng, lat, lng));
}

export interface OrderItem {
  menuItemId?: string;
  name: string;
  variant: string;
  price: number;
  quantity: number;
}

export interface Order {
  orderId: string;
  items: OrderItem[];
  totalAmount: number;
  timestamp: Date;
  dateLabel: string;
  type: OrderType;
  entryType: 'Kiosk' | 'Staff';
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  lat: number | null;
  lng: number | null;
  deliveryFee: number;
  totalDistance: number;
  paymentMethod: PaymentMethod;
  paymentStatus: string;
  status: string;
  /** Staff-only manual charges (delivery fee, lunch box, packaging). */
  fees?: OrderFee[];
}

export const orderItems = (items: readonly CartItem[]): OrderItem[] =>
  items.map((i) => ({
    ...(i.menuItemId ? { menuItemId: i.menuItemId } : {}),
    name: i.name,
    variant: i.variant,
    price: i.price,
    quantity: i.quantity,
  }));

/**
 * Short stable fingerprint of the priced cart + fees the checkout idempotency
 * key is bound to (`pendingCart`). The raw JSON it replaced could exceed the
 * 4,096-char storage slice in `normalizeDraft`, so after a reload the stored
 * copy never equalled the recomputed key: the client minted a fresh
 * idempotency key and placed a second live order (and distinct large carts
 * could collide on the truncated prefix and dedupe into a retry loop).
 * Equality-only: two passes over the same cart/fees always agree; a changed
 * line, price, or fee must not, absent a hash collision.
 */
export const CART_FINGERPRINT_LENGTH = 16;

export function cartFingerprint(items: readonly OrderItem[], fees: readonly OrderFee[]): string {
  const canonical = JSON.stringify({
    items: items.map((i) => [i.menuItemId ?? '', i.name, i.variant, i.price, i.quantity]),
    fees: fees.map((f) => [f.label, f.amount]),
  });
  // cyrb53 (public-domain, bryc): two parallel 32-bit imul lanes over the
  // canonical JSON, rendered as 16 lowercase hex chars. Sync-safe on a shared
  // tablet; the server-side idempotency fingerprint remains the authority.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < canonical.length; i += 1) {
    const ch = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

/** Generates an alphanumeric idempotency key for safe order submission retries. */
export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Fail closed: these keys double as the checkout access proof
  // (requireOrderAccess accepts a matching key), so a predictable
  // Math.random() key would let anyone who learns the doc id mint
  // sessions against another customer's unpaid order.
  throw new Error('Secure random generation is unavailable.');
}

/**
 * Places an order through the server-validated `placeOrder` callable, which
 * re-prices every line, assigns the display number and status server-side, and
 * lets `onOrderWritten` deliver the Telegram notification with retries.
 *
 * There is deliberately no client-side Firestore write here: a direct
 * `orders` create would skip server pricing, the per-IP order rate limit and
 * the idempotency fingerprint. If the callable is unavailable the kiosk shows
 * a save error instead of writing an unvalidated order (SEC-01).
 */
export async function placeOrder(
  order: Order,
  idempotencyKey?: string,
): Promise<{ docId: string | null; orderId?: string; statusToken?: string; totalAmount?: number; items?: OrderItem[]; fees?: OrderFee[]; customerName?: string; customerPhone?: string; customerAddress?: string; timestampMs?: number; errorCode?: string; errorMessage?: string }> {
  const { callFn } = await import('./firebase');
  try {
    const res = await callFn<{
      success?: boolean;
      docId?: string;
      orderId?: string;
      statusToken?: string;
      totalAmount?: number;
      items?: OrderItem[];
      fees?: OrderFee[];
      customerName?: string;
      customerPhone?: string;
      customerAddress?: string;
      timestampMs?: number;
    }>('placeOrder', {
      // 150s: the server timeout is 120s (CODING_STANDARDS.md "client
      // outlives server") and a cold instance reads the menu config and may
      // run two transactions; any shorter client deadline reports failure
      // while the order can still commit (idempotent retry recovers it, at
      // the cost of a spurious first-tap failure). Mirrors the staff callers.
      orderId: order.orderId,
      items: order.items,
      type: order.type,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      customerAddress: order.customerAddress,
      lat: order.lat,
      lng: order.lng,
      totalDistance: order.totalDistance,
      paymentMethod: order.paymentMethod,
      ...(order.fees?.length ? { fees: order.fees } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }, 150);
    if (res.success === true && typeof res.docId === 'string' && res.docId) {
      // No Telegram delivery state is returned: `onOrderWritten` + the reconciler
      // own async delivery, so the receipt must not claim (or warn about) a signal
      // the server cannot know at placement time.
      return {
        docId: res.docId,
        orderId: typeof res.orderId === 'string' && res.orderId ? res.orderId : order.orderId,
        ...(typeof res.statusToken === 'string' && res.statusToken ? { statusToken: res.statusToken } : {}),
        totalAmount: typeof res.totalAmount === 'number' && Number.isFinite(res.totalAmount)
          ? res.totalAmount
          : order.totalAmount,
        ...(Array.isArray(res.items) && res.items.length > 0 ? { items: res.items } : {}),
        ...(Array.isArray(res.fees) ? { fees: normalizeFeeList(res.fees) } : {}),
        // Server-authoritative contact details: on an idempotent retry the
        // stored (or just-persisted corrected) values describe what the
        // kitchen sees, so the receipt prefers them over the form values.
        ...(typeof res.customerName === 'string' && res.customerName ? { customerName: res.customerName } : {}),
        ...(typeof res.customerPhone === 'string' && res.customerPhone ? { customerPhone: res.customerPhone } : {}),
        ...(typeof res.customerAddress === 'string' && res.customerAddress ? { customerAddress: res.customerAddress } : {}),
        // Server placement time, preferred on the receipt over the device clock.
        ...(typeof res.timestampMs === 'number' && Number.isFinite(res.timestampMs) ? { timestampMs: res.timestampMs } : {}),
      };
    }
    return { docId: null };
  } catch (e: unknown) {
    const code = typeof (e as { code?: unknown })?.code === 'string'
      ? String((e as { code?: unknown }).code).replace(/^functions\//, '')
      : '';
    const message = typeof (e as { message?: unknown })?.message === 'string'
      ? (e as { message: string }).message.trim()
      : '';
    console.error(`Error placing order ${order.orderId}`, e);
    return {
      docId: null,
      ...(code ? { errorCode: code } : {}),
      ...(message ? { errorMessage: message } : {}),
    };
  }
}
