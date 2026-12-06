import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { paymongoSecret } from '../secrets';
import { cleanStr, optStr, cleanInt, clientIpFromRequest, enforceFixedWindowRateLimit } from '../util/security';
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
  firstPaymentId,
  hasPaidPayment,
  hasPaidPaymentForAmount,
  isCheckoutSessionReusable,
  markOrderPaidOnce,
  paidPaymentAmountCentavos,
  paymongoAuthHeader,
  requireOrderAccess,
  requireOrderDoc,
} from './paymongo';
import { feesTotalOf, normalizeStoredFees } from '../orders/fees';

const PAYMONGO_API = 'https://api.paymongo.com/v2/checkout_sessions';
const CHECKOUT_REUSE_MS = 45 * 60 * 1000;
const CHECKOUT_CREATE_LEASE_MS = 15 * 1000;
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

// Server-side price list — single source of truth for payment verification.
// MUST match app/src/data/menu.ts; test/site/price-parity.test.mjs fails when it
// drifts. Name → allowed prices (variants/collisions).
// #8: never trust client-supplied prices; they only pick name+variant+qty.
const MENU_PRICES: Record<string, number[]> = {
  'Shawarma Wrap': [99, 60], 'Shawarma All Meat': [80],
  'Shawarma Burger': [95], 'Shawarma Fries': [99], 'Shawarma Nachos': [99],
  'Shawarma Quesadilla': [99], 'Nachos & Fries Overload': [99, 150],
  'Shawarma Wrap + Fries + Drinks': [128], 'Shawarma Burger + Shawarma Wrap + Drinks': [149],
  'Combo 2 – Shawarma Wrap + Fries': [99],
  'Super Combo 1 – Burger + Fries + Drink': [99],
  'Super Combo 2 – Shawarma Wrap + Fries + Drink': [128],
  'Combo 4 – Shawarma Wrap + Burger + Fries': [139],
  'Combo 6 – Shawarma Wrap + Shawarma Burger + Drink': [150],
  'D1 – Fries + Drink': [55], 'D2 – Fries + Hotdog + Drink': [65],
  'D3 – Fries + Hotdog + Cheesestick + Drink': [75],
  'D4 – Fries + Hotdog + Cheesestick + Fried Siomai + Drink': [89],
  'Ube Halo Ice Cream': [65], 'Mango Graham Ice Cream': [65],
  'Choco Oreo Ice Cream': [65], 'Vanilla Cheese Ice Cream': [65], 'Luna Leche Flan': [20],
  // Previous names/prices below remain valid for carts from cached clients.
  'Shawarma Rice Bowl': [50], 'Lemon Yakult': [49], 'Lemon Yogurt': [49],
  'Hotdog Sandwich': [69],
  'Green Apple': [49], 'Sweet Orange': [49], 'Mixed Berries': [49], 'Four Seasons': [49],
  'Buy 1 Take 1 French Fries': [50], 'Large Fries': [75], 'Bucket Fries': [99], 'Terra Fries': [150],
  'Combo 1 – Burger + Fries': [60], 'Combo 2 – Hotdog + Fries': [60],
  'Super Combo 1 – Hotdog + Fries + Drink': [99], 'Super Combo 2 – Burger + Fries + Drink': [99],
  'Couple Snack Combo': [169], 'Combo Promo - Halo Halo + Fries + Shawarma Wrap': [149],
  'Quesadilla': [75], 'Ice Cream Halo-Halo': [65],
  'Mango-Graham Ice Cream Overload': [65], 'Leche Flan': [39],
  'Purple Taro': [39], 'Cookies N Cream': [39], 'Dark Chocolate': [39], 'Black Forest': [39],
  'Strawberry': [39], 'Rocky Road': [39], 'Choco Kisses': [39], '3 for ₱100 Coolers': [100],
  'Classic Lemonade': [49], 'Blue Lemonade': [49], 'Lemon Strawberry': [49],
  'Lemon Cucumber': [49],
  'Cookies & Cream Overload': [65], 'Chocolate Oreo': [65], 'Strawberry Oreo': [65], 'Milo Oreo Float': [65],
  'Milo Dinosaur': [65], 'Milo Float': [65], 'Cream Milo Float': [65], 'Milo Crunch': [65], 'Milo Oreo': [65],
  'Coke Float': [49], 'Chuckie Float': [65], 'Cookies and Cream Float': [65],
  'Cafe Latte': [49], 'Caramel Macchiato': [49],
  'Ice Cappuccino': [49], 'Chocolate Coffee': [49],
  'Burger Patty': [55], 'Ham & Cheese': [55], 'Cheese Burger': [65],
  'Burger with Egg': [85], 'Cheese & Egg Burger': [95],
  // Cached clients can still submit the previous name for this same ₱95 burger.
  'Egg & Cheese': [95],
  // Sulit Meals + Chicken Poppers.
  'S1 – Hungarian Sausage': [99], 'S2 – Pork Tocino': [99], 'S3 – Shawarma Rice': [99],
  'S4 – Jumbo Hotdog': [99], 'S5 – Korean Spam Musubi': [99], "Luna's Pork Sisig": [99],
  'Korean Barbeque Poppers': [99], 'Korean Yangnyeom Poppers': [99],
  'Lemon Glaze Poppers': [99], 'Teriyaki Gloss Poppers': [99],
  'Creamy Cheese Poppers': [99], 'Mango Habanero Poppers': [99],
};

// Variant-specific price map for multi-price items so a client cannot pay
// the lower variant price while labelling the order with the higher tier.
const VARIANT_PRICES: Record<string, Record<string, number>> = {
  'Shawarma Wrap': { 'Buy 1 Take 1': 99, 'Solo': 60 },
  'Nachos & Fries Overload': { 'Buddy (1–2 pax)': 99, 'Barkada (3–5 pax)': 150 },
};

export interface PricedItem {
  name: string;
  variant: string;
  price: number;
  quantity: number;
  total: number;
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
      return { name: customItem.name, variant, price, quantity, total: lineTotal };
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
 * Reconciles an already-paid PayMongo session discovered during checkout reuse,
 * returning true when the order is confirmed PAID for the expected amount.
 */
export async function reconcilePaidCheckoutSession(
  orderRef: FirebaseFirestore.DocumentReference,
  orderData: Record<string, any>,
  sessionId: string,
  payments: any[],
  markPaid = markOrderPaidOnce,
): Promise<boolean> {
  const expectedTotal = expectedPaidAmountPhp(orderData);
  if (!hasPaidPaymentForAmount(payments, expectedTotal)) return false;
  const paymentId = firstPaymentId(payments);
  const paidCentavos = paidPaymentAmountCentavos(payments);
  const { transitioned, alreadyPaid } = await markPaid(
    orderRef,
    paymentId,
    String(orderData.orderId || ''),
    sessionId,
    paidCentavos ?? undefined,
  );
  return transitioned || alreadyPaid;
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
    throw new HttpsError('failed-precondition', 'Order is already paid');
  }
  if (orderData.paymentStatus === 'PAYMENT_EXPIRED') {
    throw new HttpsError('failed-precondition', 'Order payment session has expired');
  }
}

export type CheckoutCreateLeaseOutcome =
  | { action: 'create' }
  | { action: 'in_flight' }
  | { action: 'reuse'; sessionId: string; checkoutUrl: string };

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
    assertOrderCheckoutEligible(current);
    if (
      current.paymentStatus === 'AWAITING_PAYMENT' &&
      typeof current.checkoutUrl === 'string' &&
      current.checkoutUrl.length > 0 &&
      typeof current.checkoutSessionId === 'string' &&
      current.checkoutSessionId.length > 0 &&
      current.checkoutSessionId !== supersededSessionId &&
      typeof current.checkoutCreatedAt === 'number' &&
      nowMs - current.checkoutCreatedAt < CHECKOUT_REUSE_MS
    ) {
      return {
        action: 'reuse',
        sessionId: current.checkoutSessionId,
        checkoutUrl: current.checkoutUrl,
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
): Promise<{ sessionId: string; checkoutUrl: string }> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) {
      throw new HttpsError('not-found', 'Order not found');
    }
    const current = snap.data()!;
    assertOrderCheckoutEligible(current);
    const prevIds: string[] = Array.isArray(current.checkoutSessionIds)
      ? current.checkoutSessionIds.filter((s: unknown): s is string => typeof s === 'string' && s.length > 0)
      : (typeof current.checkoutSessionId === 'string' && current.checkoutSessionId.length > 0
        ? [current.checkoutSessionId]
        : []);
    const mergedIds = Array.from(new Set([...prevIds, parsedCheckout.sessionId])).slice(-5);
    if (
      current.paymentStatus === 'AWAITING_PAYMENT' &&
      typeof current.checkoutUrl === 'string' &&
      current.checkoutUrl.length > 0 &&
      typeof current.checkoutSessionId === 'string' &&
      current.checkoutSessionId.length > 0 &&
      current.checkoutSessionId !== supersededSessionId &&
      typeof current.checkoutCreatedAt === 'number' &&
      nowMs - current.checkoutCreatedAt < CHECKOUT_REUSE_MS
    ) {
      // Concurrent call won first: keep its URL as primary, but also record this session id so payment still reconciles.
      tx.set(orderRef, {
        checkoutSessionIds: mergedIds,
        checkoutCreatingAt: null,
        ...(current.initialCheckoutSessionId
          ? {}
          : { initialCheckoutSessionId: current.checkoutSessionId }),
      }, { merge: true });
      return {
        sessionId: current.checkoutSessionId,
        checkoutUrl: current.checkoutUrl,
      };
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

export const createCheckoutSession = onCall(
  { secrets: [paymongoSecret] }, // #1
  async (request) => {
    const d = request.data || {};
    const orderDocId = cleanStr(d.orderDocId, 64, 'orderDocId');
    const orderId = cleanStr(d.orderId, 64, 'orderId');
    const amount = cleanInt(d.amount, 1000000, 'amount');
    const customerName = optStr(d.customerName, 100);
    const customerPhone = optStr(d.customerPhone, 32);

    const role = (request.auth?.token as any)?.role;
    const isStaff = !!request.auth?.uid && (role === 'staff' || role === 'admin');
    const clientIp = clientIpFromRequest(request.rawRequest) || 'unknown';
    if (!isStaff) {
      await enforceFixedWindowRateLimit(
        `checkout:create:${clientIp}`,
        CHECKOUT_RATE_MAX,
        CHECKOUT_RATE_WINDOW_MS,
        'Too many checkout attempts. Please wait a few minutes and try again.',
      );
    }

    // The payment result must land on the order document the kiosk wrote.
    const [{ orderRef, orderData }, menuConfig] = await Promise.all([
      requireOrderDoc(orderDocId),
      loadMenuConfig(),
    ]);
    requireOrderAccess(role, !!request.auth?.uid, orderDocId, orderData, {
      orderId,
      idempotencyKey: d.idempotencyKey,
    });
    assertOrderCheckoutEligible(orderData);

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
    if (trustServerPricedItems && itemsTotal !== Number(orderData.totalAmount)) {
      throw new HttpsError('failed-precondition', 'Persisted order total mismatch');
    }
    const lineItems = pricedItems.map((i) => ({
      name: i.name,
      amount: i.price * 100,
      currency: 'PHP',
      quantity: i.quantity,
    }));

    // The rider confirms delivery separately; online payment covers food only.
    if (amount !== itemsTotal) {
      throw new HttpsError('invalid-argument', 'Amount does not match order total');
    }

    const auth = paymongoAuthHeader(true);
    let supersededSessionId: string | undefined;

    // Reuse an existing fresh checkout session for this order instead of creating duplicates,
    // verifying with PayMongo first so an expired or failed link is replaced instead of recycled.
    if (
      orderData.paymentStatus === 'AWAITING_PAYMENT' &&
      typeof orderData.checkoutUrl === 'string' &&
      orderData.checkoutUrl.length > 0 &&
      typeof orderData.checkoutSessionId === 'string' &&
      orderData.checkoutSessionId.length > 0 &&
      typeof orderData.checkoutCreatedAt === 'number' &&
      Date.now() - orderData.checkoutCreatedAt < CHECKOUT_REUSE_MS
    ) {
      const liveCheck = await fetchCheckoutSessionDetailed(orderData.checkoutSessionId, auth);
      if (liveCheck.status === 'ok' && hasPaidPayment(liveCheck.session.payments)) {
        const reconciled = await reconcilePaidCheckoutSession(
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
        throw new HttpsError('failed-precondition', 'Order is already paid');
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

    const lease = await claimCheckoutCreationLease(getFirestore(), orderRef, Date.now(), supersededSessionId);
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
              payment_method_types: ['gcash', 'paymaya'],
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
      await orderRef.set({ checkoutCreatingAt: null }, { merge: true }).catch(() => {});
      if (error instanceof HttpsError) throw error;
      logger.error('Error creating PayMongo checkout:', error);
      throw new HttpsError('internal', 'Failed to create checkout session');
    }
  }
);
