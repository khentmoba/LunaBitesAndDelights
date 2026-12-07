import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import * as crypto from 'crypto';
import { phtDateLabel } from '../util';
import { cleanStr, optStr, clientIpFromRequest, enforceFixedWindowRateLimit, releaseWindowSlot } from '../util/security';
import { validateAndPriceItems } from '../payments/create_checkout';
import {
  buildCustomItemsByName,
  buildOverridesByName,
  loadMenuConfig,
  MAX_MENU_PRICE,
} from '../menu/overrides';
import { KDS_COLLECTION, buildKdsMirrorWrite, isOrderVisibleInKds } from './kds';
import { assertOrderTotalWithinCeiling, feesTotalOf, normalizeFees, normalizeStoredFees } from './fees';
import { idempotentOrderDocId, parseIdempotencyKey } from './idempotency';
import { generateStatusToken } from './order_status';

export { idempotentOrderDocId } from './idempotency';
export { parseIdempotencyKey } from './idempotency';

const ORDER_TYPES = new Set(['Pickup', 'Delivery', 'Walk-In', 'Others']);
const PAYMENT_METHODS = new Set(['Cash', 'GCash']);
const ORDER_ID_RE = /^[A-Za-z0-9_-]{4,32}$/;
const PH_MOBILE_RE = /^(\+?63|0)9\d{9}$/;
const PLACE_ORDER_RATE_WINDOW_MS = 5 * 60 * 1000;
const PLACE_ORDER_RATE_MAX = 20;

export function isValidPhMobile(phone: string): boolean {
  const compact = phone.trim().replace(/[\s-]/g, '');
  return PH_MOBILE_RE.test(compact);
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
  items: Array<{ name: string; variant: string; price: number; quantity: number }>;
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
): Array<{ name: string; variant: string; price: number; quantity: number }> | null {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 50) return null;
  const out: Array<{ name: string; variant: string; price: number; quantity: number }> = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    const name = typeof r.name === 'string' ? r.name.trim() : '';
    const variant = typeof r.variant === 'string' ? r.variant.trim() : '';
    const price = Number(r.price);
    const quantity = Number(r.quantity ?? 1);
    if (!name || !Number.isInteger(price) || price < 1 || price > MAX_MENU_PRICE) return null;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) return null;
    out.push({ name, variant, price, quantity });
  }
  return out;
}

/**
 * Server-validated order creation callable. Re-prices every item from
 * MENU_PRICES / VARIANT_PRICES and assigns totalAmount, dateLabel, timestamp,
 * status, paymentStatus, and entryType server-side.
 */
export const placeOrder = onCall(async (request) => {
  const d = request.data || {};
  const role = (request.auth?.token as any)?.role;
  const isStaff = !!request.auth?.uid && (role === 'staff' || role === 'admin');
  const clientIp = clientIpFromRequest(request.rawRequest) || 'unknown';
  const rateLimitKey = `orders:place:${clientIp}`;
  let rateCharged = false;
  if (!isStaff) {
    await enforceFixedWindowRateLimit(
      rateLimitKey,
      PLACE_ORDER_RATE_MAX,
      PLACE_ORDER_RATE_WINDOW_MS,
      'Too many orders submitted from this connection. Please wait a few minutes.',
    );
    rateCharged = true;
  }
  // An idempotent retry of an already-committed order is not a new order: refund
  // its slot so timed-out-but-saved submissions cannot lock out a shared-IP
  // (carrier NAT / shop Wi-Fi) connection. Genuinely distinct orders keep the charge.
  const refundRateSlot = async (): Promise<void> => {
    if (!rateCharged) return;
    rateCharged = false;
    await releaseWindowSlot(rateLimitKey).catch(() => {});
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

  if (!isStaff && type === 'Delivery' && customerAddress.length === 0) {
    throw new HttpsError('invalid-argument', 'Delivery address is required');
  }

  const rawLat = typeof d.lat === 'number' && Number.isFinite(d.lat) && Math.abs(d.lat) <= 90 ? d.lat : null;
  const rawLng = typeof d.lng === 'number' && Number.isFinite(d.lng) && Math.abs(d.lng) <= 180 ? d.lng : null;
  const hasValidCoords = rawLat !== null && rawLng !== null;
  const lat = hasValidCoords ? rawLat : null;
  const lng = hasValidCoords ? rawLng : null;
  const totalDistance =
    typeof d.totalDistance === 'number' && Number.isFinite(d.totalDistance) && d.totalDistance >= 0 && d.totalDistance <= 500
      ? d.totalDistance
      : 0;

  const rawOrderId = isStaff && typeof d.orderId === 'string' ? d.orderId.trim() : '';
  const orderId = rawOrderId && ORDER_ID_RE.test(rawOrderId) ? rawOrderId : serverOrderNumber();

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

  const rawIdempotencyKey = parseIdempotencyKey(d.idempotencyKey);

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
    if (matchesIdempotencyHash(existing, currentHash, legacyHash, entryType)) {
      await refundRateSlot();
      logger.info(`Order ${String(existing.orderId || '')} (${idempotentRef.id}) deduplicated via idempotencyKey`);
      return {
        success: true,
        docId: idempotentRef.id,
        orderId: String(existing.orderId || ''),
        totalAmount: Number(existing.totalAmount ?? 0),
        items: Array.isArray(existing.items) ? existing.items : candidateItems,
        fees: normalizeStoredFees(existing.fees),
        ...(typeof existing.statusToken === 'string' && existing.statusToken
          ? { statusToken: existing.statusToken }
          : {}),
      };
    }
    // Do not reject yet: custom items resolved by menuItemId may canonicalize
    // their name during validateAndPriceItems; let the transactional check decide.
  }
  const overridesByName = buildOverridesByName(menuConfig.items);
  const customItemsByName = buildCustomItemsByName(menuConfig.customItems);
  const { items, total: itemsTotal } = validateAndPriceItems(d.items, {
    overridesByName,
    customItemsByName,
    customItemsById: menuConfig.customItems,
    rejectOutOfStock: true,
  });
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
    const ref = db.collection('orders').doc(idempotentOrderDocId(rawIdempotencyKey));
    const mirrorRef = db.collection(KDS_COLLECTION).doc(ref.id);
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const existing = snap.data()!;
        if (!matchesIdempotencyHash(existing, idempotencyHash, legacyHash, entryType)) {
          throw new HttpsError('already-exists', 'Order request conflicts with an existing order');
        }
        return {
          deduplicated: true,
          orderId: String(existing.orderId || orderId),
          totalAmount: Number(existing.totalAmount ?? totalAmount),
          items: Array.isArray(existing.items) ? existing.items : items,
          fees: normalizeStoredFees(existing.fees),
          statusToken: typeof existing.statusToken === 'string' ? existing.statusToken : '',
        };
      }
      tx.set(ref, { ...payload, idempotencyHash });
      if (visibleInKds) {
        tx.set(mirrorRef, buildKdsMirrorWrite(ref.id, payload, nowTs.toMillis()));
      }
      return { deduplicated: false, orderId, totalAmount, items, fees, statusToken };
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
        ...(outcome.statusToken ? { statusToken: outcome.statusToken } : {}),
      };
    }
    logger.info(`Order ${orderId} (${ref.id}) placed via callable [${entryType}/${type}/${paymentMethod}]`);
    return { success: true, docId: ref.id, orderId, totalAmount, items, fees, statusToken };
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
  return { success: true, docId: ref.id, orderId, totalAmount, items, fees, statusToken };
});
