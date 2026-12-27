import { onCall, HttpsError, CallableRequest } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { paymongoSecret } from '../secrets';
import { isGcashEnabled } from '../util/gcash';
import { cleanStr, optStr, cleanInt, clientIpFromRequest, enforceFixedWindowRateLimit, verifySessionNotRevoked } from '../util/security';
import {
  GENERATED_MENU_CATALOG,
  GENERATED_MENU_PRICES,
  GENERATED_VARIANT_PRICES,
} from '../menu/generated_catalog';
import {
  buildCustomItemsByName,
  buildOverridesByName,
  loadMenuConfig,
  MAX_MENU_PRICE,
  type CustomMenuItem,
  type CustomMenuItemsMap,
  type MenuItemOverride,
} from '../menu/overrides';
import {
  expectedPaidAmountPhp,
  fetchCheckoutSessionDetailed,
  hasPaidPayment,
  isCheckoutSessionReusable,
  markOrderPaidOnce,
  paymongoAuthHeader,
  requireOrderAccess,
  requireOrderDoc,
} from './paymongo';
import { settleVerifiedPaidSession } from './settlement';
import { feesTotalOf, normalizeStoredFees } from '../orders/fees';

const PAYMONGO_API = 'https://api.paymongo.com/v2/checkout_sessions';
const CHECKOUT_REUSE_MS = 45 * 60 * 1000;
// The lease must outlive the whole create leg (10s PayMongo POST timeout +
// persist transaction retries) with margin, or a concurrent caller re-claims
// it mid-flight and both POSTs mint orphaned sessions. 60s ≪ the 45-minute
// reuse window, so a crashed claimant's lease still lapses quickly.
const CHECKOUT_CREATE_LEASE_MS = 60 * 1000;
const CHECKOUT_RATE_WINDOW_MS = 5 * 60 * 1000;
const CHECKOUT_RATE_MAX = 30;
const CHECKOUT_SESSION_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const ALLOWED_CHECKOUT_HOSTS = ['paymongo.com', 'gcash.com', 'paymaya.com', 'maya.ph'];

/** Validates a PayMongo checkout session payload before storing or returning it. */
export function parsePaymongoCheckoutResponse(
  json: unknown,
): { sessionId: string; checkoutUrl: string } | null {
  const data = (json as { data?: any } | null | undefined)?.data;
  const sessionId = typeof data?.id === 'string' ? data.id.trim() : '';
  const checkoutUrl = typeof data?.attributes?.checkout_url === 'string'
    ? data.attributes.checkout_url.trim()
    : '';
  if (!CHECKOUT_SESSION_ID_RE.test(sessionId) || !checkoutUrl) return null;
  try {
    const u = new URL(checkoutUrl);
    if (u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    const hostAllowed = ALLOWED_CHECKOUT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
    if (!hostAllowed) return null;
  } catch {
    return null;
  }
  return { sessionId, checkoutUrl };
}

// Server-side price list — generated from app/src/data/menu.ts (`npm run sync:menu`).
// Retired/renamed items are deliberately NOT kept valid: a client holding a
// stale cached menu hits the price-mismatch → cart-refresh path instead of
// silently ordering discontinued food at frozen prices.
// #8: never trust client-supplied prices; they only pick name+variant+qty.
const MENU_PRICES: Record<string, number[]> = { ...GENERATED_MENU_PRICES };

// Variant-specific price map for multi-price items so a client cannot pay
// the lower variant price while labelling the order with the higher tier.
const VARIANT_PRICES: Record<string, Record<string, number>> = GENERATED_VARIANT_PRICES;

// Multi-select bundles (e.g. "3 for ₱100 Coolers"): the label is a
// comma-joined flavour list, so subset-sum line prices alone cannot tell a
// valid label from an inflated one. Keyed by item name like VARIANT_PRICES.
interface MultiSelectItemInfo {
  maxSelect: number;
  variantPrices: Record<string, number>;
  basePrice: number;
}
const MULTI_SELECT_BY_NAME: Record<string, MultiSelectItemInfo> = {};
for (const entry of Object.values(GENERATED_MENU_CATALOG)) {
  if (entry.multiSelect && typeof entry.price === 'number') {
    MULTI_SELECT_BY_NAME[entry.name] = {
      maxSelect: entry.multiSelect.maxSelect,
      variantPrices: entry.multiSelect.variantPrices,
      basePrice: entry.price,
    };
  }
}

export interface PricedItem {
  name: string;
  variant: string;
  price: number;
  quantity: number;
  total: number;
  /** Live custom-item id when the line resolved to a custom item; absent for built-ins. */
  menuItemId?: string;
}

export interface PriceValidationOptions {
  overridesByName?: Record<string, MenuItemOverride>;
  customItemsByName?: Record<string, CustomMenuItem>;
  customItemsById?: CustomMenuItemsMap;
  rejectOutOfStock?: boolean;
  allowBasePriceFallback?: boolean;
  /** True only for server-created orders (`placeOrder` sets `priceVerified: true`). */
  trustServerPricedItems?: boolean;
}

/** Validates order line items against server MENU_PRICES, VARIANT_PRICES, and live overrides. */
export function validateAndPriceItems(
  rawItems: unknown,
  options?: PriceValidationOptions,
): { items: PricedItem[]; total: number } {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 50) {
    throw new HttpsError('invalid-argument', 'Invalid items');
  }
  let total = 0;
  const items: PricedItem[] = rawItems.map((i: any) => {
    const name = cleanStr(i?.name, 120, 'item name');
    const variant = optStr(i?.variant, 120);
    const quantity = cleanInt(i?.quantity ?? 1, 99, 'quantity');
    if (quantity < 1) {
      throw new HttpsError('invalid-argument', 'Invalid quantity');
    }
    const rawMenuItemId = optStr(i?.menuItemId, 64);
    const customById = rawMenuItemId && options?.customItemsById && Object.prototype.hasOwnProperty.call(options.customItemsById, rawMenuItemId)
      ? options.customItemsById[rawMenuItemId]
      : undefined;
    const customByName = !customById && options?.customItemsByName && Object.prototype.hasOwnProperty.call(options.customItemsByName, name)
      ? options.customItemsByName[name]
      : undefined;
    const customItem = customById ?? customByName;
    if (customItem) {
      if (options?.rejectOutOfStock && customItem.outOfStock) {
        throw new HttpsError('failed-precondition', `${customItem.name} is currently out of stock. Please remove it from your order.`);
      }
      const price = Number(i?.price);
      if (options?.trustServerPricedItems) {
        if (!Number.isInteger(price) || price < 1 || price > MAX_MENU_PRICE) {
          throw new HttpsError('invalid-argument', `Price mismatch for ${customItem.name}`);
        }
      } else if (price !== customItem.price) {
        throw new HttpsError('invalid-argument', `Price mismatch for ${customItem.name}`);
      }
      const lineTotal = price * quantity;
      total += lineTotal;
      // The canonical name is the *current* custom name; `menuItemId` pins the
      // line to the item so a later staff rename cannot defeat idempotent
      // dedupe (see `matchesIdempotentOrder` in place_order.ts). Always the
      // server-resolved id — never the client-supplied one, which may be a
      // garbage string that merely matched by name.
      return { name: customItem.name, variant, price, quantity, total: lineTotal, menuItemId: customItem.id };
    }
    const override = options?.overridesByName && Object.prototype.hasOwnProperty.call(options.overridesByName, name)
      ? options.overridesByName[name]
      : undefined;
    if (options?.rejectOutOfStock && override?.outOfStock) {
      throw new HttpsError('failed-precondition', `${name} is currently out of stock. Please remove it from your order.`);
    }
    const baseAllowed = Object.prototype.hasOwnProperty.call(MENU_PRICES, name)
      ? MENU_PRICES[name]
      : undefined;
    if (!baseAllowed) {
      if (options?.trustServerPricedItems) {
        const price = Number(i?.price);
        if (!Number.isInteger(price) || price < 1 || price > MAX_MENU_PRICE) {
          throw new HttpsError('invalid-argument', `Price mismatch for ${name}`);
        }
        const lineTotal = price * quantity;
        total += lineTotal;
        return { name, variant, price, quantity, total: lineTotal };
      }
      throw new HttpsError('invalid-argument', `Unknown item: ${name}`);
    }
    const multiSelect = Object.prototype.hasOwnProperty.call(MULTI_SELECT_BY_NAME, name)
      ? MULTI_SELECT_BY_NAME[name]
      : undefined;
    if (multiSelect) {
      // Mirror the client item sheet: 1..maxSelect distinct known flavours,
      // priced as the (possibly overridden) base plus each chosen variant.
      // The label is validated even on the trustServerPricedItems fast path,
      // exactly like single-variant maps above.
      const labels = variant ? variant.split(',').map((s) => s.trim()) : [];
      if (
        labels.length === 0 ||
        labels.some((label) => !label) ||
        labels.length > multiSelect.maxSelect ||
        new Set(labels).size !== labels.length ||
        labels.some((label) => !Object.prototype.hasOwnProperty.call(multiSelect.variantPrices, label))
      ) {
        throw new HttpsError('invalid-argument', `Invalid variant for ${name}`);
      }
      const variantSum = labels.reduce((sum, label) => sum + multiSelect.variantPrices[label]!, 0);
      const price = Number(i?.price);
      if (options?.trustServerPricedItems) {
        if (!Number.isInteger(price) || price < 1 || price > MAX_MENU_PRICE) {
          throw new HttpsError('invalid-argument', `Price mismatch for ${name} (${variant})`);
        }
      } else {
        const overrideBase = typeof override?.price === 'number' ? override.price : multiSelect.basePrice;
        const expected = overrideBase + variantSum;
        const baseFallback = multiSelect.basePrice + variantSum;
        if (price !== expected && !(options?.allowBasePriceFallback && price === baseFallback)) {
          throw new HttpsError('invalid-argument', `Price mismatch for ${name} (${variant})`);
        }
      }
      const lineTotal = price * quantity;
      total += lineTotal;
      return { name, variant, price, quantity, total: lineTotal };
    }
    const baseVariantMap = Object.prototype.hasOwnProperty.call(VARIANT_PRICES, name)
      ? VARIANT_PRICES[name]
      : undefined;

    let effectiveVariantMap = baseVariantMap;
    let allowed = baseAllowed;
    if (baseVariantMap && override?.variantPrices) {
      effectiveVariantMap = { ...baseVariantMap, ...override.variantPrices };
      allowed = options?.allowBasePriceFallback
        ? [...new Set([...Object.values(effectiveVariantMap), ...baseAllowed])]
        : [...new Set(Object.values(effectiveVariantMap))];
    } else if (!baseVariantMap && typeof override?.price === 'number') {
      allowed = options?.allowBasePriceFallback
        ? [...new Set([override.price, ...baseAllowed])]
        : [override.price];
    }

    const price = Number(i?.price);
    if (effectiveVariantMap) {
      if (!variant || !Object.prototype.hasOwnProperty.call(effectiveVariantMap, variant)) {
        throw new HttpsError('invalid-argument', `Invalid variant for ${name}`);
      }
      if (options?.trustServerPricedItems) {
        if (!Number.isInteger(price) || price < 1 || price > MAX_MENU_PRICE) {
          throw new HttpsError('invalid-argument', `Price mismatch for ${name} (${variant})`);
        }
      } else {
        const expectedVariantPrice = effectiveVariantMap[variant];
        const fallbackVariantPrice = options?.allowBasePriceFallback ? baseVariantMap?.[variant] : undefined;
        if (expectedVariantPrice !== price && fallbackVariantPrice !== price) {
          throw new HttpsError('invalid-argument', `Price mismatch for ${name} (${variant})`);
        }
      }
    } else if (options?.trustServerPricedItems) {
      if (!Number.isInteger(price) || price < 1 || price > MAX_MENU_PRICE) {
        throw new HttpsError('invalid-argument', `Price mismatch for ${name}`);
      }
    } else if (!allowed.includes(price)) {
      throw new HttpsError('invalid-argument', `Price mismatch for ${name}`);
    }
    const lineTotal = price * quantity;
    total += lineTotal;
    return { name, variant, price, quantity, total: lineTotal };
  });
  return { items, total };
}

/**
 * Returns the cached PayMongo checkout `{ sessionId, checkoutUrl }` stored on
 * an order when it is still fresh and has not been superseded.
 */
export function findReusableStoredCheckout(
  orderData: Record<string, any>,
  nowMs = Date.now(),
  supersededSessionId?: string,
): { sessionId: string; checkoutUrl: string } | null {
  if (
    orderData.paymentStatus === 'AWAITING_PAYMENT' &&
    typeof orderData.checkoutUrl === 'string' &&
    orderData.checkoutUrl.length > 0 &&
    typeof orderData.checkoutSessionId === 'string' &&
    orderData.checkoutSessionId.length > 0 &&
    orderData.checkoutSessionId !== supersededSessionId &&
    typeof orderData.checkoutCreatedAt === 'number' &&
    nowMs - orderData.checkoutCreatedAt < CHECKOUT_REUSE_MS
  ) {
    return {
      sessionId: orderData.checkoutSessionId,
      checkoutUrl: orderData.checkoutUrl,
    };
  }
  return null;
}

/**
 * Reconciles an already-paid PayMongo session discovered during checkout reuse.
 * Returns the typed settlement outcome so callers can distinguish a cleanly
 * applied/already-paid settlement (receipt) from money that was taken but
 * could not attach (exception queued — the shopper must keep their pending
 * handoff rather than bounce to checkout and mint a second order).
 */
export async function reconcilePaidCheckoutSession(
  orderRef: FirebaseFirestore.DocumentReference,
  orderData: Record<string, any>,
  sessionId: string,
  payments: any[],
  markPaid = markOrderPaidOnce,
): Promise<{ reconciled: boolean; paymentReview: boolean; status?: string }> {
  const outcome = await settleVerifiedPaidSession(
    {
      orderRef,
      orderDocId: orderRef.id,
      sessionId,
      payments,
      referenceNumber: String(orderData.orderId || ''),
      source: 'checkout_reuse',
      expectedTotalPhp: expectedPaidAmountPhp(orderData),
    },
    { db: (orderRef.firestore ?? {}) as FirebaseFirestore.Firestore, markPaid },
  );
  const reconciled = outcome.status === 'applied' || outcome.status === 'already_paid';
  return {
    reconciled,
    paymentReview: !reconciled,
    status: outcome.status,
  };
}

/**
 * The persisted `totalAmount` of a server-priced order is the food total plus
 * any stored manual fees (`placeOrder` persists `itemsTotal + feesTotal` with
 * `priceVerified: true`). The PayMongo amount stays food-only — the rider
 * confirms delivery separately — but the persisted-total check must include
 * the fees or every fee-carrying GCash order is rejected as a mismatch.
 */
export function expectedPersistedOrderTotal(itemsTotal: number, orderData: Record<string, any>): number {
  return itemsTotal + feesTotalOf(normalizeStoredFees(orderData.fees));
}

/** Rejects orders that cannot accept a new PayMongo checkout session. */
export function assertOrderCheckoutEligible(orderData: Record<string, any>): void {
  if (String(orderData.paymentMethod || '').toLowerCase() !== 'gcash') {
    throw new HttpsError('failed-precondition', 'Checkout session is only available for GCash orders');
  }
  if (orderData.status === 'Cancelled') {
    throw new HttpsError('failed-precondition', 'Order is cancelled');
  }
  if (orderData.status === 'Completed') {
    throw new HttpsError('failed-precondition', 'Order is already completed');
  }
  if (orderData.paymentStatus === 'PAID') {
    // A paid order is not an error: the caller returns alreadyPaid so the
    // client reaches the receipt instead of bouncing back to checkout with a
    // live cart (see the createCheckoutSession handler).
    throw new HttpsError('failed-precondition', 'Order is already paid');
  }
  if (orderData.paymentStatus === 'PAYMENT_EXPIRED') {
    throw new HttpsError('failed-precondition', 'Order payment session has expired');
  }
}

/**
 * True when the order is already paid and a fresh checkout session must not
 * be created. The handler checks this before eligibility so the paid case
 * returns `alreadyPaid` (success) instead of throwing failed-precondition,
 * which the GCash page treats as "the menu moved" and bounces a paying
 * customer back to checkout. Live only once GCash is enabled; the reuse fast
 * path already covered the 45-minute window before this check existed.
 *
 * Completed is included: an order paid and completed during a long absence
 * is still a paid order — the shopper needs the receipt, not a bounce to a
 * live cart. Only Cancelled is excluded (a cancelled paid order is a
 * refund/ops case, and assertOrderCheckoutEligible throws for it explicitly).
 */
export function isOrderAlreadyPaid(orderData: Record<string, any>): boolean {
  return (
    String(orderData.paymentMethod || '').toLowerCase() === 'gcash' &&
    orderData.paymentStatus === 'PAID' &&
    orderData.status !== 'Cancelled'
  );
}

export type CheckoutCreateLeaseOutcome =
  | { action: 'create' }
  | { action: 'in_flight' }
  | { action: 'reuse'; sessionId: string; checkoutUrl: string }
  | { action: 'already_paid'; sessionId: string };

/**
 * Acquires a short in-flight lease before calling PayMongo POST so concurrent
 * clicks on the same order do not create orphaned checkout sessions.
 */
export async function claimCheckoutCreationLease(
  db: Pick<FirebaseFirestore.Firestore, 'runTransaction'>,
  orderRef: FirebaseFirestore.DocumentReference,
  nowMs = Date.now(),
  supersededSessionId?: string,
): Promise<CheckoutCreateLeaseOutcome> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) {
      throw new HttpsError('not-found', 'Order not found');
    }
    const current = snap.data()!;
    if (isOrderAlreadyPaid(current)) {
      return {
        action: 'already_paid',
        sessionId: typeof current.checkoutSessionId === 'string' ? current.checkoutSessionId : '',
      };
    }
    assertOrderCheckoutEligible(current);
    const reusable = findReusableStoredCheckout(current, nowMs, supersededSessionId);
    if (reusable) {
      return {
        action: 'reuse',
        sessionId: reusable.sessionId,
        checkoutUrl: reusable.checkoutUrl,
      };
    }
    const creatingAt = current.checkoutCreatingAt;
    if (typeof creatingAt === 'number' && Number.isFinite(creatingAt) && nowMs - creatingAt < CHECKOUT_CREATE_LEASE_MS) {
      return { action: 'in_flight' };
    }
    tx.set(orderRef, { checkoutCreatingAt: nowMs }, { merge: true });
    return { action: 'create' };
  });
}

/**
 * Releases a creation lease only if this caller still owns it. The lease may
 * have expired mid-flight and been re-claimed by a concurrent caller, whose
 * in-flight creation must not be clobbered by this caller's failure path.
 */
export async function releaseCheckoutCreationLease(
  db: Pick<FirebaseFirestore.Firestore, 'runTransaction'>,
  orderRef: FirebaseFirestore.DocumentReference,
  claimMs: number,
): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) return false;
    if (snap.data()!.checkoutCreatingAt !== claimMs) return false;
    tx.set(orderRef, { checkoutCreatingAt: null }, { merge: true });
    return true;
  });
}

/**
 * Persists a newly created PayMongo checkout session inside a transaction,
 * returning the authoritative `{ sessionId, checkoutUrl }` directly from the
 * transaction so a contention retry cannot leak state from a lost attempt.
 */
export async function persistCheckoutSession(
  db: Pick<FirebaseFirestore.Firestore, 'runTransaction'>,
  orderRef: FirebaseFirestore.DocumentReference,
  parsedCheckout: { sessionId: string; checkoutUrl: string },
  itemsTotal: number,
  nowMs = Date.now(),
  supersededSessionId?: string,
): Promise<{ sessionId: string; checkoutUrl: string; alreadyPaid?: boolean }> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) {
      throw new HttpsError('not-found', 'Order not found');
    }
    const current = snap.data()!;
    if (isOrderAlreadyPaid(current)) {
      // Paid between the POST and persist: do not revive AWAITING_PAYMENT on
      // a settled order; the caller reports alreadyPaid so the shopper
      // reaches the receipt instead of bouncing back with a live cart.
      // Clear the creation lease like the other persist branches: the caller
      // returns success from here (the catch-only release never runs), so
      // leaving it set would make a fast retry hit `in_flight` spuriously.
      tx.set(orderRef, { checkoutCreatingAt: null }, { merge: true });
      return {
        sessionId: typeof current.checkoutSessionId === 'string' ? current.checkoutSessionId : '',
        checkoutUrl: '',
        alreadyPaid: true,
      };
    }
    assertOrderCheckoutEligible(current);
    const prevIds: string[] = Array.isArray(current.checkoutSessionIds)
      ? current.checkoutSessionIds.filter((s: unknown): s is string => typeof s === 'string' && s.length > 0)
      : (typeof current.checkoutSessionId === 'string' && current.checkoutSessionId.length > 0
        ? [current.checkoutSessionId]
        : []);
    const mergedIds = Array.from(new Set([...prevIds, parsedCheckout.sessionId])).slice(-20);
    const reusable = findReusableStoredCheckout(current, nowMs, supersededSessionId);
    if (reusable) {
      // Concurrent call won first: keep its URL as primary, but also record this session id so payment still reconciles.
      tx.set(orderRef, {
        checkoutSessionIds: mergedIds,
        checkoutCreatingAt: null,
        ...(current.initialCheckoutSessionId
          ? {}
          : { initialCheckoutSessionId: current.checkoutSessionId }),
      }, { merge: true });
      return reusable;
    }
    const storedFeesTotal = feesTotalOf(normalizeStoredFees(current.fees));
    tx.set(orderRef, {
      checkoutSessionId: parsedCheckout.sessionId,
      checkoutSessionIds: mergedIds,
      ...(current.initialCheckoutSessionId
        ? {}
        : { initialCheckoutSessionId: current.checkoutSessionId || parsedCheckout.sessionId }),
      checkoutUrl: parsedCheckout.checkoutUrl,
      checkoutCreatedAt: nowMs,
      checkoutCreatingAt: null,
      paymentMethod: 'GCash',
      paymentStatus: 'AWAITING_PAYMENT',
      totalAmount: itemsTotal + storedFeesTotal,
      verifiedTotal: itemsTotal,
    }, { merge: true });
    return {
      sessionId: parsedCheckout.sessionId,
      checkoutUrl: parsedCheckout.checkoutUrl,
    };
  });
}

/** The amount the GCash screen must show: the server-priced food total. */
export function assertClientAmountMatchesServer(request: CallableRequest, itemsTotal: number): void {
  const d = (request.data ?? {}) as Record<string, unknown>;
  const amount = cleanInt(d.amount, 1000000, 'amount');
  if (amount !== itemsTotal) {
    logger.warn('createCheckoutSession: client amount differs from server-priced total; rejecting', {
      orderId: typeof d.orderId === 'string' ? d.orderId : '',
      orderDocId: typeof d.orderDocId === 'string' ? d.orderDocId : '',
      clientAmount: amount,
      serverItemsTotal: itemsTotal,
    });
    throw new HttpsError('failed-precondition', 'Menu prices changed. Please review your order total and try again.');
  }
}

export const createCheckoutSession = onCall(
  // 120s: cold start + order/config reads + a stored-session re-check (10s)
  // + the PayMongo POST (10s) can exceed the 60s default; the client allows
  // 150s (gcash.astro), so the client outlives the server.
  { secrets: [paymongoSecret], timeoutSeconds: 120 }, // #1
  async (request) => {
    // Rate-limit before any validation: malformed payloads must consume
    // budget too, or the validation CPU above is a free flood vector.
    const role = (request.auth?.token as any)?.role;
    const isStaff = !!request.auth?.uid && (role === 'staff' || role === 'admin');
    // Staff claim = rate-limit exemption + order-proof bypass on this
    // callable; enforce live-session revocation exactly like
    // requireStaffAsync so a revoked token fails closed (see placeOrder).
    if (isStaff) await verifySessionNotRevoked(request, { failClosedOnInconclusive: true });
    // M7: no derivable IP → scope by the (shape-validated later) order doc id
    // so one mis-proxied source cannot exhaust the shared 'unknown' bucket
    // for every no-IP caller (mirrors order_status probeRateKeyFor).
    const rawClientIp = clientIpFromRequest(request.rawRequest);
    const noIpOrderId = typeof request.data?.orderDocId === 'string' && request.data.orderDocId.trim().length > 0
      ? request.data.orderDocId.trim()
      : '';
    const clientIp = rawClientIp || (noIpOrderId ? `noip-doc:${noIpOrderId}` : 'unknown');
    if (!isStaff) {
      await enforceFixedWindowRateLimit(
        `checkout:create:${clientIp}`,
        CHECKOUT_RATE_MAX,
        CHECKOUT_RATE_WINDOW_MS,
        'Too many checkout attempts. Please wait a few minutes and try again.',
      );
    }

    const d = request.data || {};
    const orderDocId = cleanStr(d.orderDocId, 64, 'orderDocId');
    const orderId = cleanStr(d.orderId, 64, 'orderId');
    // The client amount is validated against the server total below by
    // assertClientAmountMatchesServer; that re-check is authoritative.
    cleanInt(d.amount, 1000000, 'amount');
    const customerName = optStr(d.customerName, 100);
    const customerPhone = optStr(d.customerPhone, 32);

    // The payment result must land on the order document the kiosk wrote.
    const [{ orderRef, orderData }, menuConfig] = await Promise.all([
      requireOrderDoc(orderDocId),
      loadMenuConfig(),
    ]);
    requireOrderAccess(role, !!request.auth?.uid, orderDocId, orderData, {
      orderId,
      idempotencyKey: d.idempotencyKey,
      statusToken: typeof d.statusToken === 'string' ? d.statusToken : undefined,
    });
    // Already paid (e.g. the customer paid, then returned after the
    // 45-minute session-reuse window): report success so the GCash page can
    // show the receipt. Throwing failed-precondition here would bounce a
    // paying customer back to checkout with their cart still live.
    if (isOrderAlreadyPaid(orderData)) {
      return {
        success: true,
        alreadyPaid: true,
        checkoutSessionId: typeof orderData.checkoutSessionId === 'string' ? orderData.checkoutSessionId : '',
      };
    }
    assertOrderCheckoutEligible(orderData);

    // GCash kill switch (audit 2026-12-10, D1): GCash is dormant (UI tile
    // disabled pending the owner's enable/retire decision), so refuse new
    // checkout sessions here — after the alreadyPaid return above, so a
    // customer who paid while the switch was on still reaches the receipt.
    // Webhook/verify settlement is unaffected either way.
    if (!isGcashEnabled()) {
      throw new HttpsError('failed-precondition', 'GCash payment is not available yet. Please pay with cash.');
    }

    // Price strictly from the authoritative persisted order items, never client-supplied items.
    const overridesByName = buildOverridesByName(menuConfig.items);
    const customItemsByName = buildCustomItemsByName(menuConfig.customItems);
    const trustServerPricedItems = orderData.priceVerified === true;
    const { items: pricedItems, total: itemsTotal } = validateAndPriceItems(orderData.items, {
      overridesByName,
      customItemsByName,
      customItemsById: menuConfig.customItems,
      rejectOutOfStock: false,
      allowBasePriceFallback: true,
      trustServerPricedItems,
    });
    if (trustServerPricedItems && expectedPersistedOrderTotal(itemsTotal, orderData) !== Number(orderData.totalAmount)) {
      throw new HttpsError('failed-precondition', 'Persisted order total mismatch');
    }
    const lineItems = pricedItems.map((i) => ({
      name: i.name,
      amount: i.price * 100,
      currency: 'PHP',
      quantity: i.quantity,
    }));

    // The rider confirms delivery separately; online payment covers food only.
    // The GCash screen shows the amount snapshotted at placement, so a
    // mismatch here means the menu moved under the order: reject before any
    // PayMongo session exists and let the client refresh the cart and review
    // the new total instead of authorizing a different charge than displayed.
    assertClientAmountMatchesServer(request, itemsTotal);

    const auth = paymongoAuthHeader(true);
    let supersededSessionId: string | undefined;

    // Reuse an existing fresh checkout session for this order instead of creating duplicates,
    // verifying with PayMongo first so an expired or failed link is replaced instead of recycled.
    const storedCheckout = findReusableStoredCheckout(orderData);
    if (storedCheckout) {
      const liveCheck = await fetchCheckoutSessionDetailed(storedCheckout.sessionId, auth);
      if (liveCheck.status === 'ok' && hasPaidPayment(liveCheck.session.payments)) {
        const { reconciled } = await reconcilePaidCheckoutSession(
          orderRef,
          orderData,
          orderData.checkoutSessionId,
          liveCheck.session.payments,
        );
        if (reconciled) {
          return {
            success: true,
            alreadyPaid: true,
            checkoutSessionId: orderData.checkoutSessionId,
          };
        }
        // Paid money surfaced but could not attach (amount/duplicate/session
        // refusal recorded as a durable exception). Never throw
        // failed-precondition here: the GCash page treats it as a stale
        // order and clears idempotency, minting a duplicate after payment.
        // Surface paidAmountMismatch so the page keeps its pending state.
        logger.warn('createCheckoutSession: paid checkout session could not attach (staff review queued)', {
          orderDocId,
          orderId,
          checkoutSessionId: orderData.checkoutSessionId,
        });
        return {
          success: true,
          paidAmountMismatch: true,
          checkoutSessionId: orderData.checkoutSessionId,
        };
      }
      if (isCheckoutSessionReusable(liveCheck)) {
        return {
          success: true,
          checkoutUrl: orderData.checkoutUrl,
          checkoutSessionId: orderData.checkoutSessionId,
        };
      }
      supersededSessionId = orderData.checkoutSessionId;
    }

    const claimMs = Date.now();
    const lease = await claimCheckoutCreationLease(getFirestore(), orderRef, claimMs, supersededSessionId);
    if (lease.action === 'already_paid') {
      return {
        success: true,
        alreadyPaid: true,
        checkoutSessionId: lease.sessionId,
      };
    }
    if (lease.action === 'reuse') {
      return {
        success: true,
        checkoutUrl: lease.checkoutUrl,
        checkoutSessionId: lease.sessionId,
      };
    }
    if (lease.action === 'in_flight') {
      throw new HttpsError('aborted', 'Checkout session is already being created. Please retry in a moment.');
    }

    try {
      const response = await fetch(PAYMONGO_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          data: {
            attributes: {
              line_items: lineItems,
              // GCash only: eligibility, stored paymentMethod, and the
              // confirmation copy all assume GCash. Offering PayMaya here let a
              // Maya payment settle an order recorded as GCash.
              payment_method_types: ['gcash'],
              success_url: 'https://lunabitesanddelights.web.app/payment/success',
              cancel_url: 'https://lunabitesanddelights.web.app/payment/cancel',
              reference_number: orderId,
              description: `Luna Bites & Delights Order #${orderId}`,
              metadata: {
                order_id: orderId,
                order_doc_id: orderDocId,
                customer_name: String(orderData.customerName || customerName || ''),
                customer_phone: String(orderData.customerPhone || customerPhone || ''),
              },
            },
          },
        }),
      });

      let json: any = null;
      try {
        json = await response.json();
      } catch {
        json = null;
      }
      if (!response.ok) {
        logger.error(`PayMongo create checkout failed (HTTP ${response.status}):`, json?.errors ?? response.statusText);
        if (response.status === 429 || response.status >= 500) {
          throw new HttpsError('unavailable', 'Payment provider temporarily unavailable');
        }
        throw new HttpsError('internal', 'Payment provider error'); // #17: don't leak provider detail
      }

      const parsedCheckout = parsePaymongoCheckoutResponse(json);
      if (!parsedCheckout) {
        logger.error('PayMongo create checkout returned malformed session payload');
        throw new HttpsError('internal', 'Payment provider error');
      }

      let resolvedSessionId: string;
      let resolvedCheckoutUrl: string;
      try {
        const persisted = await persistCheckoutSession(
          getFirestore(),
          orderRef,
          parsedCheckout,
          itemsTotal,
          Date.now(),
          supersededSessionId,
        );
        if (persisted.alreadyPaid) {
          return {
            success: true,
            alreadyPaid: true,
            checkoutSessionId: persisted.sessionId,
          };
        }
        resolvedSessionId = persisted.sessionId;
        resolvedCheckoutUrl = persisted.checkoutUrl;
      } catch (persistErr) {
        logger.warn(
          `Failed to persist PayMongo session ${parsedCheckout.sessionId} for order ${orderId}; provider session may be orphaned`,
          persistErr,
        );
        throw persistErr;
      }

      logger.info(`Checkout session resolved for order ${orderId}: ${resolvedSessionId}`);
      // #17: only what the client needs to redirect.
      return { success: true, checkoutUrl: resolvedCheckoutUrl, checkoutSessionId: resolvedSessionId };
    } catch (error: any) {
      await releaseCheckoutCreationLease(getFirestore(), orderRef, claimMs).catch((e) => {
        logger.warn(`Checkout-creation lease release failed for order ${orderId}; a stale lease may block checkout retries until it lapses`, e);
      });
      if (error instanceof HttpsError) throw error;
      logger.error('Error creating PayMongo checkout:', error);
      throw new HttpsError('internal', 'Failed to create checkout session');
    }
  }
);
