import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import * as crypto from 'crypto';
import { phtDateLabel } from '../util';
import { cleanStr, optStr, clientIpFromRequest, enforceFixedWindowRateLimit, releaseWindowSlot, verifySessionNotRevoked } from '../util/security';
import { validateAndPriceItems } from '../payments/create_checkout';
import {
  buildCustomItemsByName,
  buildOverridesByName,
  loadMenuConfig,
  MAX_MENU_PRICE,
} from '../menu/overrides';
import { KDS_COLLECTION, buildKdsMirrorWrite, isOrderVisibleInKds } from './kds';
import { assertOrderTotalWithinCeiling, feesTotalOf, normalizeFees, normalizeStoredFees } from './fees';
import { idempotentOrderDocId, requireIdempotencyKey } from './idempotency';
import { generateStatusToken } from './order_status';
import { isGcashEnabled } from '../util/gcash';

export { idempotentOrderDocId } from './idempotency';
export { parseIdempotencyKey, requireIdempotencyKey } from './idempotency';

const ORDER_TYPES = new Set(['Pickup', 'Delivery', 'Walk-In', 'Others']);
const PAYMENT_METHODS = new Set(['Cash', 'GCash']);
const PH_MOBILE_RE = /^(\+?63|0)9\d{9}$/;
const PLACE_ORDER_RATE_WINDOW_MS = 5 * 60 * 1000;
/** Per-IP ceiling: the pre-validation flood brake. Raised from 20 — many
 *  distinct customers share carrier-NAT / office / school IPs at lunch rush,
 *  and the per-phone budget below is what actually throttles a person. */
const PLACE_ORDER_IP_RATE_MAX = 100;
/** Shared ceiling for all no-IP-derivable callers (D2): bounds a key-rotating flood while staying far above legitimate no-IP order volume. */
const PLACE_ORDER_NOIP_CEILING_MAX = 300;
/** Per-IP+phone budget once the phone is validated: throttles one person
 *  reordering in a loop without locking out neighbours on the same IP. */
const PLACE_ORDER_PHONE_RATE_MAX = 10;

export function isValidPhMobile(phone: string): boolean {
  const compact = phone.trim().replace(/[\s-]/g, '');
  return PH_MOBILE_RE.test(compact);
}

/** Rate-limit key component for a validated PH mobile: '+639…' digit form, so
 *  '09171234567', '+639171234567', and '63 917 123 4567' share one budget. */
export function phoneRateKeyPart(phone: string): string {
  const compact = phone.trim().replace(/[\s-]/g, '');
  const digits = compact.startsWith('+') ? compact.slice(1) : compact;
  return digits.startsWith('63') ? digits : `63${digits.replace(/^0/, '')}`;
}

/** Per-person rate-limit key: IP+phone scoped (never phone alone), so one
 *  connection looping orders throttles while a stranger who knows the
 *  customer's number cannot burn their budget from another network. */
export function phonePlaceRateKey(clientIp: string, customerPhone: string): string {
  return `orders:place:phone:${clientIp}:${phoneRateKeyPart(customerPhone)}`;
}

// Kitchen bases, mirroring app/src/kiosk/order.ts (STORE / BASE2). The
// distance is an audit field, so it is computed server-side from the
// validated coordinates instead of trusting the client's copy.
const KITCHEN_BASES = [
  { lat: 9.020509, lng: 125.517591 },
  { lat: 9.121259, lng: 125.5429739 },
] as const;

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const p = 0.017453292519943295;
  const a = 0.5 - Math.cos((lat2 - lat1) * p) / 2 + (Math.cos(lat1 * p) * Math.cos(lat2 * p) * (1 - Math.cos((lng2 - lng1) * p))) / 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
}

/** Kilometres from the nearer kitchen base, clamped to the legacy ≤500 envelope. */
export function serverTotalDistanceKm(lat: number | null, lng: number | null): number {
  if (lat === null || lng === null) return 0;
  const distance = Math.min(
    haversineKm(KITCHEN_BASES[0].lat, KITCHEN_BASES[0].lng, lat, lng),
    haversineKm(KITCHEN_BASES[1].lat, KITCHEN_BASES[1].lng, lat, lng),
  );
  return Number.isFinite(distance) && distance >= 0 && distance <= 500 ? distance : 0;
}

/** Legacy SHA-256 fingerprint (pre-entryType) for seamless dedupe across deploy boundaries. */
export function legacyOrderPayloadFingerprint(input: {
  type: string;
  paymentMethod: string;
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  lat?: number | null;
  lng?: number | null;
  items: Array<{ name: string; variant: string; price: number; quantity: number }>;
}): string {
  const canonical = JSON.stringify({
    type: input.type,
    paymentMethod: input.paymentMethod,
    customerName: input.customerName,
    customerPhone: input.customerPhone,
    customerAddress: input.customerAddress,
    lat: input.lat ?? null,
    lng: input.lng ?? null,
    items: input.items.map((i) => [i.name, i.variant, i.price, i.quantity]),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/** Matches either the current fingerprint or a pre-deploy legacy hash with identical entryType. */
export function matchesIdempotencyHash(
  existing: { idempotencyHash?: unknown; entryType?: unknown },
  currentHash: string,
  legacyHash: string,
  entryType: string,
): boolean {
  if (existing.idempotencyHash === currentHash) return true;
  return existing.entryType === entryType && existing.idempotencyHash === legacyHash;
}

/**
 * Contact + fulfilment details blanked out of a dedupe fingerprint: who the
 * kitchen calls and where the order goes are correctable after a lost
 * response (while still Pending), so they must not defeat identity matching.
 * Payment method stays — a Cash↔GCash switch is a different order.
 */
export function fulfilmentCorrectionInput<T extends Parameters<typeof orderPayloadFingerprint>[0]>(input: T): T {
  return { ...input, customerName: '', customerPhone: '', customerAddress: '', type: '', lat: null, lng: null };
}

/**
 * Order-identity fingerprint: the same canonical payload as
 * {@link orderPayloadFingerprint} with contact details blanked. A retry that
 * only fixes a name/phone/address typo is still the same order — contact
 * fields are who the kitchen calls, not what was ordered — so they must not
 * turn a dedupe into a duplicate order when the client reuses its key.
 *
 * Fulfilment fields are blanked too ({@link fulfilmentCorrectionInput}):
 * type, customerAddress, lat/lng are where the order goes, not what was
 * ordered. A customer whose first submit timed out but committed may then
 * fix the order type (Pickup ↔ Delivery) or nudge the map pin and retry with
 * the same idempotency key; including those fields here would miss dedupe,
 * throw already-exists, and the client would clear its key and place a second
 * live order next to the committed one. The correction is persisted by the
 * Pending-only branches in `placeOrder` (see `fulfilmentChanged`), and only
 * while the kitchen has not started. Entry type, payment method, items and
 * fees (in the identity fingerprint) still pin the order, so a genuinely
 * different cart under the same key never matches.
 */
export function orderIdentityFingerprint(
  input: Parameters<typeof orderPayloadFingerprint>[0],
): string {
  return orderPayloadFingerprint(fulfilmentCorrectionInput(input));
}

/**
 * Price-insensitive cart fingerprint: same canonical shape as
 * {@link orderPayloadFingerprint} but with contact details blanked, item
 * prices replaced by a constant, fee lines dropped entirely, and fulfilment
 * fields blanked (see {@link fulfilmentCorrectionInput}). A retry whose
 * items were committed before a live price/override edit (or, for Cash staff
 * orders, a fee edit) carries stale client prices the server no longer
 * accepts — without this fingerprint the retry misses dedupe, the client
 * clears its idempotency key, and the next tap places a second live order
 * next to the committed one. Item names, variants, quantities, payment
 * method and entry type still pin the cart, so a genuinely different cart
 * under the same key never matches.
 *
 * Items are keyed by `menuItemId ?? name`: a staff rename of a custom item
 * (same id, new name) between the commit and the retry must not defeat
 * dedupe once the cart line has been synced to the new name — same item,
 * same order. Legacy orders stored before `menuItemId` persisted key by
 * name, and incoming lines key by name too, so pre-fix orders still dedupe.
 */
export function orderCartFingerprint(
  input: Parameters<typeof orderPayloadFingerprint>[0],
): string {
  return orderPayloadFingerprint({
    ...fulfilmentCorrectionInput(input),
    items: input.items.map((i) => ({ name: i.menuItemId ?? i.name, variant: i.variant, price: 0, quantity: i.quantity })),
    fees: [],
  });
}

/**
 * Id-based twin of {@link orderIdentityFingerprint}: same contact/fulfilment
 * blanking, but items are keyed by `menuItemId ?? name` instead of name, so a
 * staff rename of a custom item between commit and retry still matches the
 * stored order (which keeps the pre-rename name; only the id is stable).
 * Legacy stored orders without `menuItemId` key by name on both sides.
 */
export function orderIdentityIdFingerprint(
  input: Parameters<typeof orderPayloadFingerprint>[0],
): string {
  return orderPayloadFingerprint({
    ...fulfilmentCorrectionInput(input),
    items: input.items.map((i) => ({ name: i.menuItemId ?? i.name, variant: i.variant, price: i.price, quantity: i.quantity })),
  });
}

/** Server custom-item id shape (`custom_<lowercase alnum/underscore>`, bounded). */
const FINGERPRINT_MENU_ITEM_ID_RE = /^custom_[a-z0-9_]{4,40}$/;

function storedFingerprintItems(
  existing: { items?: unknown },
): Array<{ name: string; variant: string; price: number; quantity: number; menuItemId?: string }> {
  if (!Array.isArray(existing.items)) return [];
  return existing.items.map((raw) => {
    const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    // Only well-shaped server ids participate in id-keyed dedupe; anything
    // else keys by name (legacy orders stored before `menuItemId` persisted).
    const menuItemId = typeof r.menuItemId === 'string' && FINGERPRINT_MENU_ITEM_ID_RE.test(r.menuItemId) ? r.menuItemId : undefined;
    return {
      name: typeof r.name === 'string' ? r.name : '',
      variant: typeof r.variant === 'string' ? r.variant : '',
      price: typeof r.price === 'number' && Number.isFinite(r.price) ? r.price : 0,
      quantity: typeof r.quantity === 'number' && Number.isFinite(r.quantity) ? r.quantity : 0,
      ...(menuItemId ? { menuItemId } : {}),
    };
  });
}

/** An incoming line counts as "explained" by the stored order when it is the
 * same item (id first, then name), variant and quantity; price may have moved. */
function cartLineMatchesStored(
  incoming: { name: string; variant: string; quantity: number; menuItemId?: string },
  stored: { name: string; variant: string; quantity: number; menuItemId?: string },
): boolean {
  if (incoming.variant !== stored.variant || incoming.quantity !== stored.quantity) return false;
  if (incoming.menuItemId && stored.menuItemId) return incoming.menuItemId === stored.menuItemId;
  return incoming.name === stored.name;
}

/**
 * True when every incoming line is explained by a stored line, allowing the
 * stored order to carry extra lines the incoming cart no longer has. This is
 * the deleted-custom-item case: a staff delete between commit and retry makes
 * the cart sync drop the line, and the resubmit must dedupe to the original
 * order (it keeps the deleted line on KDS) instead of minting a second live
 * order. The incoming cart may never add lines or change quantities against
 * the stored order — genuinely different carts still conflict.
 */
function incomingCartIsSubsetOfStored(
  incoming: Array<{ name: string; variant: string; quantity: number; menuItemId?: string }>,
  stored: Array<{ name: string; variant: string; quantity: number; menuItemId?: string }>,
): boolean {
  if (incoming.length === 0 || incoming.length > stored.length) return false;
  const used = new Set<number>();
  for (const line of incoming) {
    const idx = stored.findIndex((s, i) => !used.has(i) && cartLineMatchesStored(line, s));
    if (idx === -1) return false;
    used.add(idx);
  }
  return true;
}

/**
 * True when `existing` is the same order as the incoming retry: either the
 * full payload hash matches, the contact-blanked identity matches (the
 * retry only edited name/phone/address), or the price/fee-insensitive cart
 * fingerprint matches (the retry's client prices/fees went stale after a
 * live menu or fee edit; the stored prices win). Fulfilment details (type,
 * address, pin coordinates) are blanked out of the identity/cart
 * fingerprints, so a retry that corrects them still matches and the
 * correction is persisted while Pending (see `buildPendingCorrectionWrite`).
 * A genuinely different cart under the same key still does not match,
 * because items, fees, payment method and entry type are all part of the
 * identity.
 */
export function matchesIdempotentOrder(
  existing: {
    idempotencyHash?: unknown;
    entryType?: unknown;
    type?: unknown;
    paymentMethod?: unknown;
    lat?: unknown;
    lng?: unknown;
    items?: unknown;
    fees?: unknown;
  },
  currentHash: string,
  legacyHash: string,
  entryType: string,
  incomingIdentityHash: string,
  incomingCartHash?: string,
  incomingIdentityIdHash?: string,
  incomingItems?: Array<{ name: string; variant: string; quantity: number; menuItemId?: string }>,
  incomingPaymentMethod?: string,
): boolean {
  if (matchesIdempotencyHash(existing, currentHash, legacyHash, entryType)) return true;
  const storedItems = storedFingerprintItems(existing);
  const storedCommon = {
    entryType: typeof existing.entryType === 'string' && existing.entryType ? existing.entryType : 'Kiosk',
    type: typeof existing.type === 'string' ? existing.type : '',
    paymentMethod: typeof existing.paymentMethod === 'string' ? existing.paymentMethod : '',
    customerName: '',
    customerPhone: '',
    customerAddress: '',
    lat: typeof existing.lat === 'number' && Number.isFinite(existing.lat) ? existing.lat : null,
    lng: typeof existing.lng === 'number' && Number.isFinite(existing.lng) ? existing.lng : null,
    fees: normalizeStoredFees(existing.fees),
  };
  const storedIdentity = orderIdentityFingerprint({ ...storedCommon, items: storedItems });
  if (storedIdentity === incomingIdentityHash) return true;
  // Id-keyed identity: a custom-item rename between commit and retry changes
  // the stored line's name but not its `menuItemId`, so the name-keyed hashes
  // above miss while this one still matches. Legacy stored orders (no
  // `menuItemId`) key by name on both sides via the `?? name` fallback.
  if (incomingIdentityIdHash) {
    const storedIdentityId = orderIdentityIdFingerprint({ ...storedCommon, items: storedItems });
    if (storedIdentityId === incomingIdentityIdHash) return true;
  }
  if (incomingCartHash === undefined) return false;
  const storedCart = orderCartFingerprint({ ...storedCommon, items: storedItems });
  if (storedCart === incomingCartHash) return true;
  // Deleted-custom-item subset: the cart sync dropped a line staff deleted
  // after the original commit, so the incoming cart is a strict subset of the
  // stored one. Dedupe to the original (which keeps the line on KDS) rather
  // than minting a second live order next to it. Entry type and payment
  // method still pin the match (same guards as the cart fingerprint).
  if (incomingItems && incomingItems.length > 0 && incomingItems.length < storedItems.length) {
    const storedEntry = typeof existing.entryType === 'string' && existing.entryType ? existing.entryType : 'Kiosk';
    // `paymentMethod` keys the idempotency doc's identity just like the cart
    // fingerprint: a Cash↔GCash switch under the same key is a different order.
    if (storedEntry === entryType && storedCommon.paymentMethod === (incomingPaymentMethod ?? storedCommon.paymentMethod)
      && incomingCartIsSubsetOfStored(incomingItems, storedItems)) {
      return true;
    }
  }
  return false;
}

/**
 * True when a deduped retry corrects fulfilment details (order type,
 * address, or pin coordinates) relative to the committed order. Such a
 * correction is only persisted while the order is still Pending — past
 * Pending the kitchen may already be working from the original details.
 */
export function fulfilmentChanged(
  existing: { type?: unknown; customerAddress?: unknown; lat?: unknown; lng?: unknown },
  next: { type: string; customerAddress: string; lat: number | null; lng: number | null },
): boolean {
  if (typeof existing.type === 'string' && existing.type !== next.type) return true;
  if (String(existing.customerAddress ?? '') !== next.customerAddress) return true;
  const storedLat = typeof existing.lat === 'number' && Number.isFinite(existing.lat) ? existing.lat : null;
  const storedLng = typeof existing.lng === 'number' && Number.isFinite(existing.lng) ? existing.lng : null;
  return storedLat !== next.lat || storedLng !== next.lng;
}

/** Millisecond time from a stored order timestamp (Firestore Timestamp, Date, or epoch number), else null. */
export function storedTimestampMs(raw: unknown): number | null {
  if (!raw) return null;
  const r = raw as { toMillis?: unknown; seconds?: unknown; _seconds?: unknown; toDate?: unknown };
  if (typeof r.toMillis === 'function') {
    const ms = (r.toMillis as () => number)();
    return Number.isFinite(ms) ? ms : null;
  }
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.getTime() : null;
  const seconds = typeof r.seconds === 'number' ? r.seconds : typeof r._seconds === 'number' ? r._seconds : null;
  if (seconds !== null && Number.isFinite(seconds)) return seconds * 1000;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  return null;
}

/**
 * Builds the Pending-only correction write for a deduped retry: persisted
 * contact + fulfilment details, applied to both the order doc and its KDS
 * mirror. Returns null when nothing changed or the order is past Pending
 * (the stored details stay authoritative).
 */
export function buildPendingCorrectionWrite(args: {
  existing: Record<string, unknown>;
  status: unknown;
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  type: string;
  lat: number | null;
  lng: number | null;
  totalDistance: number;
}): { orderPatch: Record<string, unknown>; merged: Record<string, unknown> } | null {
  const { existing, status, customerName, customerPhone, customerAddress, type, lat, lng, totalDistance } = args;
  const contactChanged =
    String(existing.customerName ?? '') !== customerName ||
    String(existing.customerPhone ?? '') !== customerPhone ||
    String(existing.customerAddress ?? '') !== customerAddress;
  if (status !== 'Pending' || (!contactChanged && !fulfilmentChanged(existing, { type, customerAddress, lat, lng }))) {
    return null;
  }
  // paymentStatus is derived from the order type for staff POS sales: a
  // Walk-In/Others order is rung up PAID at the counter, while Pickup /
  // Delivery follow the payment method (Cash NOT PAID, GCash AWAITING). A
  // correction that crosses that boundary must recompute it, or a POS sale
  // corrected to Pickup would stay PAID (claiming money never collected)
  // and a Pickup corrected to Walk-In would stay NOT PAID (losing the sale).
  // The derivation mirrors `placeOrder`'s own (posSale + paymentMethod);
  // the stored entryType says whether this is a staff order at all.
  //
  // The recompute is gated on the boundary actually being crossed (stored
  // type vs corrected type): within a side, the stored paymentStatus is
  // settlement truth — a staff GCash order already PAID via PayMongo must
  // never be demoted to AWAITING_PAYMENT by a contact/pin edit under the
  // same key, and a POS PAID stays PAID on a Walk-In <-> Others correction.
  const isStaffOrder = existing.entryType === 'Staff';
  const storedType = typeof existing.type === 'string' ? existing.type : '';
  const storedPosSale = isStaffOrder && (storedType === 'Walk-In' || storedType === 'Others');
  const posSale = isStaffOrder && (type === 'Walk-In' || type === 'Others');
  const paymentMethod = typeof existing.paymentMethod === 'string' ? existing.paymentMethod : '';
  const derivedPaymentStatus = posSale
    ? 'PAID'
    : paymentMethod === 'GCash'
      ? 'AWAITING_PAYMENT'
      : 'NOT PAID';
  const crossesPosBoundary = isStaffOrder && posSale !== storedPosSale;
  const orderPatch = {
    customerName,
    customerPhone,
    customerAddress,
    type,
    lat,
    lng,
    totalDistance,
    ...(crossesPosBoundary && derivedPaymentStatus !== existing.paymentStatus ? { paymentStatus: derivedPaymentStatus } : {}),
  };
  return { orderPatch, merged: { ...existing, ...orderPatch } };
}

/** Canonical SHA-256 fingerprint of an order payload to prevent cross-user idempotency collisions. */
export function orderPayloadFingerprint(input: {
  entryType?: string;
  type: string;
  paymentMethod: string;
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  lat?: number | null;
  lng?: number | null;
  items: Array<{ name: string; variant: string; price: number; quantity: number; menuItemId?: string }>;
  fees?: Array<{ label: string; amount: number }>;
}): string {
  const canonical = JSON.stringify({
    entryType: input.entryType ?? 'Kiosk',
    type: input.type,
    paymentMethod: input.paymentMethod,
    customerName: input.customerName,
    customerPhone: input.customerPhone,
    customerAddress: input.customerAddress,
    lat: input.lat ?? null,
    lng: input.lng ?? null,
    // Name-keyed on purpose: the full-payload hash must stay byte-compatible
    // with already-stored `idempotencyHash` values. Id-aware dedupe lives in
    // the identity/cart fingerprints compared by `matchesIdempotentOrder`.
    items: input.items.map((i) => [i.name, i.variant, i.price, i.quantity]),
    fees: (input.fees ?? []).map((f) => [f.label, f.amount]),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function serverOrderNumber(at = new Date()): string {
  const pht = new Date(at.getTime() + 8 * 3600_000);
  const two = (n: number) => String(n).padStart(2, '0');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `LU-${two(pht.getUTCFullYear() % 100)}${two(pht.getUTCMonth() + 1)}${two(pht.getUTCDate())}-${two(pht.getUTCHours())}${two(pht.getUTCMinutes())}${two(pht.getUTCSeconds())}-${suffix}`;
}

export function normalizeRequestItemsForFingerprint(
  rawItems: unknown,
): Array<{ name: string; variant: string; price: number; quantity: number; menuItemId?: string }> | null {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 50) return null;
  const out: Array<{ name: string; variant: string; price: number; quantity: number; menuItemId?: string }> = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    // `menuItemId` rides along (well-shaped server ids only, mirroring
    // `storedFingerprintItems`) so the id-keyed identity/cart fingerprints
    // can pin custom-item lines across a staff rename; built-in lines carry
    // none and key by name. A garbage id is dropped here rather than
    // poisoning every later dedupe fingerprint.
    const menuItemId = typeof r.menuItemId === 'string' && FINGERPRINT_MENU_ITEM_ID_RE.test(r.menuItemId.trim()) ? r.menuItemId.trim() : undefined;
    const name = typeof r.name === 'string' ? r.name.trim() : '';
    const variant = typeof r.variant === 'string' ? r.variant.trim() : '';
    const price = Number(r.price);
    const quantity = Number(r.quantity ?? 1);
    if (!name || !Number.isInteger(price) || price < 1 || price > MAX_MENU_PRICE) return null;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) return null;
    out.push({ name, variant, price, quantity, ...(menuItemId ? { menuItemId } : {}) });
  }
  return out;
}

/**
 * Server-validated order creation callable. Re-prices every item from
 * MENU_PRICES / VARIANT_PRICES and assigns totalAmount, dateLabel, timestamp,
 * status, paymentStatus, and entryType server-side.
 */
// 120s: a cold instance may read the menu config and run two transactions;
// the 60s default leaves little headroom, and timeouts here are retried
// through idempotency, so the server should outlive the client's deadline.
export const placeOrder = onCall({ timeoutSeconds: 120 }, async (request) => {
  const d = request.data || {};
  const role = (request.auth?.token as any)?.role;
  const isStaff = !!request.auth?.uid && (role === 'staff' || role === 'admin');
  // A staff claim here buys rate-limit exemption, staff fees, and POS PAID
  // status, so it must survive the same revocation check as requireStaffAsync:
  // a demoted/deleted staffer's live token must not keep POS privileges until
  // expiry. Anonymous/customer callers never reach this (no Auth call).
  if (isStaff) await verifySessionNotRevoked(request, { failClosedOnInconclusive: true });
  const rawClientIp = clientIpFromRequest(request.rawRequest);
  // M7: with no derivable IP the per-IP brake and the IP+phone budget key off
  // 'unknown' — one mis-proxied source exhausts the shared buckets for every
  // no-IP caller. Scope the brake by the request's idempotency-key class
  // (hashed, so it never lands in a bucket key raw) when present; the phone
  // budget still binds per phone via phonePlaceRateKey below.
  const noIpKey = typeof d.idempotencyKey === 'string' && d.idempotencyKey.trim().length > 0
    ? d.idempotencyKey.trim()
    : '';
  const clientIp = rawClientIp || (noIpKey
    ? `noip:${crypto.createHash('sha256').update(noIpKey).digest('hex').slice(0, 16)}`
    : 'unknown');
  const ipRateLimitKey = `orders:place:ip:${clientIp}`;
  // Refund bookkeeping: every charge made below is recorded here (with the
  // windowStart it landed in) and released by refundRateSlot() when this call
  // turns out to be an idempotent retry.
  const chargedSlots: { key: string; windowStart: number }[] = [];
  let rateCharged = false;
  if (!isStaff) {
    // D2: the no-IP brake above keys on the client-minted idempotency key,
    // which the kiosk mints fresh per distinct submission (checkout-submit.ts)
    // and an attacker rotates for free, so per-key buckets alone remove the
    // flood brake. Charge a shared no-IP ceiling alongside, sized far above
    // legitimate no-IP order volume yet far below an unbounded flood.
    if (!rawClientIp) {
      const ceilingKey = 'orders:place:noip-ceiling';
      const ceilingWindowStart = await enforceFixedWindowRateLimit(
        ceilingKey,
        PLACE_ORDER_NOIP_CEILING_MAX,
        PLACE_ORDER_RATE_WINDOW_MS,
        'Too many orders submitted. Please wait a few minutes.',
      );
      chargedSlots.push({ key: ceilingKey, windowStart: ceilingWindowStart });
    }
    // Pre-validation per-IP flood brake (raised ceiling — see the constant).
    const ipWindowStart = await enforceFixedWindowRateLimit(
      ipRateLimitKey,
      PLACE_ORDER_IP_RATE_MAX,
      PLACE_ORDER_RATE_WINDOW_MS,
      'Too many orders submitted from this connection. Please wait a few minutes.',
    );
    chargedSlots.push({ key: ipRateLimitKey, windowStart: ipWindowStart });
    rateCharged = true;
  }
  // An idempotent retry of an already-committed order is not a new order: refund
  // its slots so timed-out-but-saved submissions cannot lock out a shared-IP
  // (carrier NAT / shop Wi-Fi) connection. Genuinely distinct orders keep the charge.
  const refundRateSlot = async (): Promise<void> => {
    if (!rateCharged) return;
    rateCharged = false;
    // Window-scoped: a retry deduped in a later window refunds nothing.
    for (const slot of chargedSlots) {
      await releaseWindowSlot(slot.key, PLACE_ORDER_RATE_WINDOW_MS, slot.windowStart).catch((e) => {
        logger.warn(`Rate-slot refund failed for ${slot.key}; shared-IP callers may see a spurious lockout until the window lapses`, e);
      });
    }
    chargedSlots.length = 0;
  };

  const type = cleanStr(d.type, 16, 'type');
  if (!ORDER_TYPES.has(type)) {
    throw new HttpsError('invalid-argument', 'Invalid order type');
  }
  if ((type === 'Walk-In' || type === 'Others') && !isStaff) {
    throw new HttpsError('permission-denied', 'Staff access required for this order type');
  }

  const paymentMethod = cleanStr(d.paymentMethod, 16, 'paymentMethod');
  if (!PAYMENT_METHODS.has(paymentMethod)) {
    throw new HttpsError('invalid-argument', 'Invalid payment method');
  }

  const customerName = cleanStr(d.customerName, 100, 'customerName');
  const customerPhone = optStr(d.customerPhone, 32);
  const customerAddress = optStr(d.customerAddress, 300);

  if (!isStaff && !isValidPhMobile(customerPhone)) {
    throw new HttpsError('invalid-argument', 'Valid PH mobile number is required');
  }

  // B-2: local validation runs BEFORE the per-phone charge. Address/pin/key
  // failures are cheap and deterministic — charging for them let a buggy
  // client burn its own phone budget and lock itself out (the IP flood brake
  // above stays pre-validation by design: it must throttle garbage fast).
  if (!isStaff && type === 'Delivery' && customerAddress.length === 0) {
    throw new HttpsError('invalid-argument', 'Delivery address is required');
  }

  const rawLat = typeof d.lat === 'number' && Number.isFinite(d.lat) && Math.abs(d.lat) <= 90 ? d.lat : null;
  const rawLng = typeof d.lng === 'number' && Number.isFinite(d.lng) && Math.abs(d.lng) <= 180 ? d.lng : null;
  const hasValidCoords = rawLat !== null && rawLng !== null;
  const lat = hasValidCoords ? rawLat : null;
  const lng = hasValidCoords ? rawLng : null;
  // The kiosk always pins coordinates before confirming a delivery (the map
  // pick is not optional there); a direct callable request without them
  // would leave the rider flow with typed text and no map/photo leg.
  if (!isStaff && type === 'Delivery' && !hasValidCoords) {
    throw new HttpsError('invalid-argument', 'Delivery map pin is required');
  }
  // Audit distance is server-computed from the validated coordinates; the
  // client-supplied `totalDistance` is ignored (server-authoritative rule).
  const totalDistance = serverTotalDistanceKm(lat, lng);

  // B-2 (idempotency half): a malformed key is a client bug, not an order
  // attempt — parse it before the phone charge so it cannot burn the budget
  // (the IP flood brake above already throttled the garbage). Non-staff
  // callers must send one (audit 2026-12-13): a keyless retry would mint a
  // duplicate order instead of deduping; staff POS stays key-optional.
  const rawIdempotencyKey = requireIdempotencyKey(d.idempotencyKey, { isStaff });

  // Per-person budget, charged only now that the phone is validated: distinct
  // customers behind one carrier-NAT IP no longer lock each other out — each
  // IP+phone pair gets its own budget, while one phone looping orders from
  // one connection still throttles. Keyed by IP+phone (not phone alone) so a
  // stranger who knows a customer's number cannot burn that customer's budget
  // from a different network.
  if (!isStaff) {
    const phoneRateLimitKey = phonePlaceRateKey(clientIp, customerPhone);
    const phoneWindowStart = await enforceFixedWindowRateLimit(
      phoneRateLimitKey,
      PLACE_ORDER_PHONE_RATE_MAX,
      PLACE_ORDER_RATE_WINDOW_MS,
      'Too many orders submitted from this number. Please wait a few minutes.',
    );
    chargedSlots.push({ key: phoneRateLimitKey, windowStart: phoneWindowStart });
  }

  // The server always mints the display number: a client-supplied one (the
  // kiosk's 3-char suffix, ~33k values per second) can collide across two POS
  // terminals submitting in the same second, minting two orders with one
  // number and ambiguity in Telegram alerts, KDS search and receipts. The
  // response returns orderId and clients already prefer it.
  const orderId = serverOrderNumber();

  const status = 'Pending';
  const entryType = isStaff ? 'Staff' : 'Kiosk';
  // POS-only types are rung up by staff and paid at the counter. Customer-facing
  // types keep the normal payment flow even when a staff session is active, so a
  // kiosk left signed in cannot mark a customer's GCash order PAID.
  const posSale = isStaff && (type === 'Walk-In' || type === 'Others');
  const paymentStatus = posSale
    ? 'PAID'
    : paymentMethod === 'GCash'
      ? 'AWAITING_PAYMENT'
      : 'NOT PAID';

  // Only staff ring up manual charges; a kiosk shopper's fees are always empty.
  const fees = isStaff ? normalizeFees(d.fees) : [];

  const db = getFirestore();
  const customerAddressForHash = type === 'Delivery' ? customerAddress : type;
  const latForHash = type === 'Delivery' ? lat : null;
  const lngForHash = type === 'Delivery' ? lng : null;

  // Check idempotency before enforcing live stock/price overrides so retries of an
  // already-created order still deduplicate cleanly if staff edits the menu mid-retry.
  // The idempotency read and the menu config load are independent, so they share
  // one round trip instead of paying for two when the config cache is cold.
  const candidateItems = rawIdempotencyKey ? normalizeRequestItemsForFingerprint(d.items) : null;
  const idempotentRef = candidateItems && rawIdempotencyKey
    ? db.collection('orders').doc(idempotentOrderDocId(rawIdempotencyKey))
    : null;
  const [existingSnap, menuConfig] = await Promise.all([
    idempotentRef ? idempotentRef.get() : Promise.resolve(null),
    loadMenuConfig(db),
  ]);

  if (idempotentRef && existingSnap?.exists && candidateItems) {
    const existing = existingSnap.data()!;
    const fpInput = {
      entryType,
      type,
      paymentMethod,
      customerName,
      customerPhone,
      customerAddress: customerAddressForHash,
      lat: latForHash,
      lng: lngForHash,
      items: candidateItems,
      fees,
    };
    const currentHash = orderPayloadFingerprint(fpInput);
    const legacyHash = legacyOrderPayloadFingerprint(fpInput);
    const identityHash = orderIdentityFingerprint(fpInput);
    const identityIdHash = orderIdentityIdFingerprint(fpInput);
    const cartHash = orderCartFingerprint(fpInput);
    if (matchesIdempotentOrder(existing, currentHash, legacyHash, entryType, identityHash, cartHash, identityIdHash, candidateItems, paymentMethod)) {
      // Matched order: dedupe HERE, never by falling through to live-menu
      // revalidation below — a price/stock edit mid-retry would throw there,
      // the client would clear the idempotency key, and the next tap would
      // place a duplicate order. A contact-only correction is persisted
      // inside this branch's transaction instead (re-read, Pending-only),
      // so the corrected details reach the kitchen without re-pricing.
      const mirrorRef = db.collection(KDS_COLLECTION).doc(idempotentRef.id);
      const outcome = await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(idempotentRef);
        if (!freshSnap.exists) return null;
        const fresh = freshSnap.data()!;
        // The doc still exists but stopped matching since the early read
        // (e.g. a concurrent staff fee edit): reject like the main
        // transaction below instead of falling through to live-menu
        // revalidation, which could throw and orphan the committed order.
        if (!matchesIdempotentOrder(fresh, currentHash, legacyHash, entryType, identityHash, cartHash, identityIdHash, candidateItems, paymentMethod)) {
          throw new HttpsError('already-exists', 'Order request conflicts with an existing order');
        }
        // Same order, corrected contact/fulfilment details (name, phone,
        // address, order type, delivery pin): persist while still Pending
        // so the corrected details reach the kitchen/rider. Past Pending
        // the stored details stay authoritative.
        const correction = buildPendingCorrectionWrite({
          existing: fresh,
          status: fresh.status,
          customerName,
          customerPhone,
          customerAddress: type === 'Delivery' ? customerAddress : type,
          type,
          lat: latForHash,
          lng: lngForHash,
          totalDistance: serverTotalDistanceKm(latForHash, lngForHash),
        });
        const persistContact = correction !== null;
        if (correction) {
          tx.update(idempotentRef, correction.orderPatch);
          if (isOrderVisibleInKds(correction.merged)) {
            tx.set(mirrorRef, buildKdsMirrorWrite(idempotentRef.id, correction.merged, Date.now()));
          }
        }
        return {
          orderId: String(fresh.orderId || ''),
          totalAmount: Number(fresh.totalAmount ?? 0),
          items: Array.isArray(fresh.items) ? fresh.items : candidateItems,
          fees: normalizeStoredFees(fresh.fees),
          customerName: persistContact ? customerName : String(fresh.customerName ?? ''),
          customerPhone: persistContact ? customerPhone : String(fresh.customerPhone ?? ''),
          customerAddress: persistContact ? customerAddressForHash : String(fresh.customerAddress ?? ''),
          statusToken: typeof fresh.statusToken === 'string' && fresh.statusToken ? fresh.statusToken : '',
          timestampMs: storedTimestampMs(fresh.timestamp),
        };
      });
      if (outcome) {
        await refundRateSlot();
        logger.info(`Order ${outcome.orderId} (${idempotentRef.id}) deduplicated via idempotencyKey`);
        return {
          success: true,
          docId: idempotentRef.id,
          orderId: outcome.orderId,
          totalAmount: outcome.totalAmount,
          items: outcome.items,
          fees: outcome.fees,
          customerName: outcome.customerName,
          customerPhone: outcome.customerPhone,
          customerAddress: outcome.customerAddress,
          ...(outcome.timestampMs !== null && outcome.timestampMs !== undefined ? { timestampMs: outcome.timestampMs } : {}),
          ...(outcome.statusToken ? { statusToken: outcome.statusToken } : {}),
        };
      }
      // The doc vanished between the early read and this transaction: fall
      // through so the transactional path below decides.
    }
    // Do not reject yet: custom items resolved by menuItemId may canonicalize
    // their name during validateAndPriceItems; let the transactional check decide.
  }
  // GCash kill switch (audit 2026-12-10, D1): GCash is dormant (UI tile
  // disabled pending the owner's enable/retire decision), so refuse new
  // GCash orders here — after the idempotent dedupe above. A retry of an
  // order minted while the switch was on still dedupes instead of being
  // rejected; only genuinely new GCash orders stop. Cash is unaffected.
  if (paymentMethod === 'GCash' && !isGcashEnabled()) {
    throw new HttpsError('failed-precondition', 'GCash payment is not available yet. Please pay with cash.');
  }
  const overridesByName = buildOverridesByName(menuConfig.items);
  const customItemsByName = buildCustomItemsByName(menuConfig.customItems);
  let items: ReturnType<typeof validateAndPriceItems>['items'];
  let itemsTotal: number;
  try {
    const priced = validateAndPriceItems(d.items, {
      overridesByName,
      customItemsByName,
      customItemsById: menuConfig.customItems,
      rejectOutOfStock: true,
    });
    items = priced.items;
    itemsTotal = priced.total;
  } catch (validationErr: any) {
    // A retry of an already-committed order must not be pre-empted by a
    // live-menu edit (rename + out-of-stock): the early match above uses
    // the client's stale item names, and strict validation now throws where
    // the transactional dedupe below would have matched the stored order.
    // Re-canonicalize with rejectOutOfStock:false (menuItemId still resolves
    // the renamed custom item to its stored fingerprint name) and compare
    // inside a fresh transaction so a vanished/stale doc cannot fake a
    // success; only a genuine match returns the stored order.
    const code = validationErr?.code;
    if (
      rawIdempotencyKey && idempotentRef && existingSnap?.exists && candidateItems
      && (code === 'failed-precondition' || code === 'invalid-argument')
    ) {
      let canonical: Array<{ name: string; variant: string; price: number; quantity: number; menuItemId?: string }> | null = null;
      try {
        const relaxed = validateAndPriceItems(d.items, {
          overridesByName,
          customItemsByName,
          customItemsById: menuConfig.customItems,
          rejectOutOfStock: false,
        });
        canonical = relaxed.items.map((i) => ({ name: i.name, variant: i.variant, price: i.price, quantity: i.quantity, ...(i.menuItemId ? { menuItemId: i.menuItemId } : {}) }));
      } catch {
        canonical = null;
      }
      if (canonical) {
        const retryHash = orderPayloadFingerprint({
          entryType, type, paymentMethod, customerName, customerPhone,
          customerAddress: customerAddressForHash, lat: latForHash, lng: lngForHash,
          items: canonical, fees,
        });
        const retryLegacy = legacyOrderPayloadFingerprint({
          type, paymentMethod, customerName, customerPhone,
          customerAddress: customerAddressForHash, lat: latForHash, lng: lngForHash,
          items: canonical,
        });
        const retryIdentity = orderIdentityFingerprint({
          entryType, type, paymentMethod, customerName, customerPhone,
          customerAddress: customerAddressForHash, lat: latForHash, lng: lngForHash,
          items: canonical, fees,
        });
        const retryIdentityId = orderIdentityIdFingerprint({
          entryType, type, paymentMethod, customerName, customerPhone,
          customerAddress: customerAddressForHash, lat: latForHash, lng: lngForHash,
          items: canonical, fees,
        });
        const retryCart = orderCartFingerprint({
          entryType, type, paymentMethod, customerName, customerPhone,
          customerAddress: customerAddressForHash, lat: latForHash, lng: lngForHash,
          items: canonical, fees,
        });
        const deduped = await db.runTransaction(async (tx) => {
          const freshSnap = await tx.get(idempotentRef);
          if (!freshSnap.exists) return null;
          const fresh = freshSnap.data()!;
          if (!matchesIdempotentOrder(fresh, retryHash, retryLegacy, entryType, retryIdentity, retryCart, retryIdentityId, canonical ?? undefined, paymentMethod)) return null;
          // Same order: persist a Pending contact/fulfilment correction
          // exactly like the two early-return paths above. This branch is
          // reached only when live-menu revalidation threw, so without the
          // correction a type/pin fix in this retry would be silently
          // dropped even though the blanked fingerprints matched.
          const correction = buildPendingCorrectionWrite({
            existing: fresh,
            status: fresh.status,
            customerName,
            customerPhone,
            customerAddress: type === 'Delivery' ? customerAddress : type,
            type,
            lat: latForHash,
            lng: lngForHash,
            totalDistance: serverTotalDistanceKm(latForHash, lngForHash),
          });
          if (correction) {
            tx.update(idempotentRef, correction.orderPatch);
            if (isOrderVisibleInKds(correction.merged)) {
              tx.set(db.collection(KDS_COLLECTION).doc(idempotentRef.id), buildKdsMirrorWrite(idempotentRef.id, correction.merged, Date.now()));
            }
            return correction.merged;
          }
          return fresh;
        }).catch((dedupeErr: unknown) => {
          // A null return inside the callback means "no matching committed
          // doc", so a rejected transaction is a genuine infrastructure
          // failure (Firestore unavailable/deadline/contention exhaustion).
          // Swallowing it and rethrowing the validation error below strands
          // the committed order: the client sees e.g. out-of-stock, syncs its
          // cart, and drops the idempotency key, so the next submit mints a
          // duplicate next to the committed one. Surface `unavailable`
          // instead — the client keeps its pending state and a later retry
          // (same key) dedupes. Rate slots stay charged, which matches the
          // `unavailable` handling of the main transactional path.
          logger.error(`Relaxed-revalidation dedupe transaction failed for idempotencyKey doc ${idempotentRef!.id}`, dedupeErr);
          throw new HttpsError('unavailable', 'Order service temporarily unavailable. Please try again shortly.');
        });
        if (deduped) {
          await refundRateSlot();
          logger.info(`Order ${String(deduped.orderId || '')} (${idempotentRef.id}) deduplicated via idempotencyKey after live-menu validation throw`);
          return {
            success: true,
            docId: idempotentRef.id,
            orderId: String(deduped.orderId || ''),
            totalAmount: Number(deduped.totalAmount ?? 0),
            items: Array.isArray(deduped.items) ? deduped.items : candidateItems,
            fees: normalizeStoredFees(deduped.fees),
            customerName: String(deduped.customerName ?? ''),
            customerPhone: String(deduped.customerPhone ?? ''),
            customerAddress: String(deduped.customerAddress ?? ''),
            timestampMs: storedTimestampMs(deduped.timestamp),
            ...(typeof deduped.statusToken === 'string' && deduped.statusToken ? { statusToken: deduped.statusToken } : {}),
          };
        }
      }
    }
    throw validationErr;
  }
  const feesTotal = feesTotalOf(fees);
  const totalAmount = itemsTotal + feesTotal;
  assertOrderTotalWithinCeiling(totalAmount);

  const nowTs = Timestamp.now();
  const statusToken = generateStatusToken();
  const payload = {
    orderId,
    statusToken,
    items,
    itemsCount: items.reduce((sum, item) => sum + item.quantity, 0),
    totalAmount,
    fees,
    feesTotal,
    timestamp: nowTs,
    dateLabel: phtDateLabel(),
    type,
    entryType,
    customerName,
    customerPhone,
    customerAddress: type === 'Delivery' ? customerAddress : type,
    lat: type === 'Delivery' ? lat : null,
    lng: type === 'Delivery' ? lng : null,
    deliveryFee: 0,
    totalDistance: type === 'Delivery' ? totalDistance : 0,
    paymentMethod,
    paymentStatus,
    status,
    checkoutSessionId: null,
    paymongoPaymentId: null,
    priceVerified: true,
  };
  const visibleInKds = isOrderVisibleInKds(payload);

  if (rawIdempotencyKey) {
    const fingerprintInput = {
      entryType,
      type,
      paymentMethod,
      customerName,
      customerPhone,
      customerAddress: payload.customerAddress,
      lat: payload.lat,
      lng: payload.lng,
      items,
      fees,
    };
    const idempotencyHash = orderPayloadFingerprint(fingerprintInput);
    const legacyHash = legacyOrderPayloadFingerprint(fingerprintInput);
    const identityHash = orderIdentityFingerprint(fingerprintInput);
    const identityIdHash = orderIdentityIdFingerprint(fingerprintInput);
    const cartHash = orderCartFingerprint(fingerprintInput);
    const ref = db.collection('orders').doc(idempotentOrderDocId(rawIdempotencyKey));
    const mirrorRef = db.collection(KDS_COLLECTION).doc(ref.id);
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const existing = snap.data()!;
        if (!matchesIdempotentOrder(existing, idempotencyHash, legacyHash, entryType, identityHash, cartHash, identityIdHash, items, paymentMethod)) {
          throw new HttpsError('already-exists', 'Order request conflicts with an existing order');
        }
        // Same order, corrected contact/fulfilment details (name, phone,
        // address, order type, delivery pin): persist the fix (and its KDS
        // mirror) while the order is still Pending. Past Pending the
        // kitchen may already be working from the original details, so the
        // stored ones stay authoritative. Delivery requirements for the
        // corrected payload were re-validated before this transaction.
        const correction = buildPendingCorrectionWrite({
          existing,
          status: existing.status,
          customerName,
          customerPhone,
          customerAddress: payload.customerAddress,
          type: payload.type,
          lat: payload.lat,
          lng: payload.lng,
          totalDistance: payload.totalDistance,
        });
        const persistContact = correction !== null;
        if (correction) {
          tx.update(ref, correction.orderPatch);
          if (isOrderVisibleInKds(correction.merged)) {
            tx.set(mirrorRef, buildKdsMirrorWrite(ref.id, correction.merged, Date.now()));
          }
        }
        return {
          deduplicated: true,
          orderId: String(existing.orderId || orderId),
          totalAmount: Number(existing.totalAmount ?? totalAmount),
          items: Array.isArray(existing.items) ? existing.items : items,
          fees: normalizeStoredFees(existing.fees),
          customerName: persistContact ? customerName : String(existing.customerName ?? ''),
          customerPhone: persistContact ? customerPhone : String(existing.customerPhone ?? ''),
          customerAddress: persistContact ? payload.customerAddress : String(existing.customerAddress ?? ''),
          statusToken: typeof existing.statusToken === 'string' ? existing.statusToken : '',
          timestampMs: storedTimestampMs(existing.timestamp),
        };
      }
      tx.set(ref, { ...payload, idempotencyHash });
      if (visibleInKds) {
        tx.set(mirrorRef, buildKdsMirrorWrite(ref.id, payload, nowTs.toMillis()));
      }
      return {
        deduplicated: false, orderId, totalAmount, items, fees, statusToken,
        customerName: payload.customerName, customerPhone: payload.customerPhone, customerAddress: payload.customerAddress,
        timestampMs: nowTs.toMillis(),
      };
    });
    if (outcome.deduplicated) {
      await refundRateSlot();
      logger.info(`Order ${outcome.orderId} (${ref.id}) deduplicated via idempotencyKey`);
      return {
        success: true,
        docId: ref.id,
        orderId: outcome.orderId,
        totalAmount: outcome.totalAmount,
        items: outcome.items,
        fees: outcome.fees,
        customerName: outcome.customerName,
        customerPhone: outcome.customerPhone,
        customerAddress: outcome.customerAddress,
        ...(outcome.timestampMs !== null && outcome.timestampMs !== undefined ? { timestampMs: outcome.timestampMs } : {}),
        ...(outcome.statusToken ? { statusToken: outcome.statusToken } : {}),
      };
    }
    logger.info(`Order ${orderId} (${ref.id}) placed via callable [${entryType}/${type}/${paymentMethod}]`);
    return {
      success: true, docId: ref.id, orderId, totalAmount, items, fees, statusToken,
      customerName: payload.customerName, customerPhone: payload.customerPhone, customerAddress: payload.customerAddress,
      timestampMs: nowTs.toMillis(),
    };
  }

  const ref = db.collection('orders').doc();
  if (visibleInKds) {
    const batch = db.batch();
    batch.set(ref, payload);
    batch.set(db.collection(KDS_COLLECTION).doc(ref.id), buildKdsMirrorWrite(ref.id, payload, nowTs.toMillis()));
    await batch.commit();
  } else {
    await ref.set(payload);
  }

  logger.info(`Order ${orderId} (${ref.id}) placed via callable [${entryType}/${type}/${paymentMethod}]`);
  return {
    success: true, docId: ref.id, orderId, totalAmount, items, fees, statusToken,
    customerName: payload.customerName, customerPhone: payload.customerPhone, customerAddress: payload.customerAddress,
    timestampMs: nowTs.toMillis(),
  };
});
