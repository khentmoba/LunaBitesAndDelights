// Deep checkout submit pipeline: owns validation order, idempotency-key
// lifecycle, placeOrder error taxonomy, live menu re-sync, and receipt/payment
// handoff behind one typed outcome union.
import type { MenuItem } from '../data/menu.ts';
import type { CartItem } from './cart.ts';
import type { OrderFee } from './fees.ts';
import type { PendingPayment, Receipt } from './handoff.ts';
import {
  fetchPublicMenuConfig,
  syncCartWithOverrides,
  type MenuConfigData,
} from './menu-overrides.ts';
import {
  localStamp,
  newIdempotencyKey,
  sliceCodeUnits,
  orderItems,
  orderNumberFor,
  phtDateLabel,
  isPosSale,
  placeOrder,
  rejectionFor,
  statusesFor,
  validateName,
  validatePhone,
  type Order,
  type OrderItem,
  type OrderType,
  type PaymentMethod,
} from './order.ts';

/**
 * Server validation messages a shopper can act on as written. Anything else
 * keeps the generic copy, so internal wording never reaches the kiosk.
 */
const SAFE_SERVER_MESSAGE = /order total is too large|a fee |fees can |each fee|fees must be a list|at most \d+ fees|valid PH mobile|delivery (map pin|address) is required|invalid (order type|payment method)/i;

const PHT_STAMP = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Manila',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** 'YYYY-MM-DD  HH:MM' in Philippine time, matching the server's day stamp. */
function phtStamp(ms: number): string {
  const parts = PHT_STAMP.formatToParts(new Date(ms));
  const v = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${v('year')}-${v('month')}-${v('day')}  ${v('hour')}:${v('minute')}`;
}

export interface CheckoutSubmitInput {
  items: CartItem[];
  orderType: OrderType;
  paymentMethod: PaymentMethod;
  rawName: string;
  rawPhone: string;
  rawAddress: string;
  lat: number | null;
  lng: number | null;
  distance: number;
  isStaff: boolean;
  fees: OrderFee[];
  total: number;
  cartKey: string;
  pendingDocId: string | null;
  pendingNumber: string | null;
  pendingCart: string | null;
  idempotencyKey: string | null;
  catalogItems: readonly MenuItem[];
  onIdempotencyKey?: (key: string, cartKey: string) => void;
}

export type CheckoutSubmitOutcome =
  | { kind: 'invalid'; message: string; focus?: 'name' | 'phone'; touchPhone?: boolean }
  | { kind: 'cart-refreshed'; updatedItems: CartItem[]; message: string; clearPending: true }
  | { kind: 'retry'; message: string; clearPending: boolean; resetCart?: boolean }
  | { kind: 'needs-payment'; docId: string; orderNumber: string; cartKey: string; pending: PendingPayment }
  | { kind: 'placed'; receipt: Receipt };

export interface CheckoutSubmitDeps {
  submitOrder?: typeof placeOrder;
  /** Live menu refresh. Returning `null` (or throwing) means "could not verify
   *  the menu" — distinct from a verified config, even an empty one. */
  loadMenuConfig?: () => Promise<MenuConfigData | null>;
  now?: () => Date;
  generateIdempotencyKey?: () => string;
}

export async function submitCheckoutOrder(
  input: CheckoutSubmitInput,
  deps: CheckoutSubmitDeps = {},
): Promise<CheckoutSubmitOutcome> {
  if (input.items.length === 0) {
    return { kind: 'invalid', message: 'Your order slip is empty. Please add items first.' };
  }

  const delivery = input.orderType === 'Delivery';
  const name = input.rawName.trim() || (input.isStaff ? (input.orderType === 'Walk-In' ? 'Walk-in Customer' : 'Customer') : '');
  const phone = input.rawPhone.trim() || (input.isStaff ? 'N/A' : '');
  const address = delivery ? input.rawAddress.trim() : input.orderType;

  const nameError = input.isStaff ? null : validateName(name);
  const phoneValidationError = input.isStaff ? null : validatePhone(phone);
  let validationError = (nameError ?? phoneValidationError) ?? rejectionFor(name, input.items.length, phone);
  if (!validationError && delivery && (address.length === 0 || input.lat == null || input.lng == null)) {
    validationError = 'Please pin your delivery address on the map.';
  }
  if (validationError) {
    const focus = nameError ? 'name' : phoneValidationError ? 'phone' : undefined;
    return {
      kind: 'invalid',
      message: validationError,
      ...(focus ? { focus } : {}),
      touchPhone: !input.isStaff && Boolean(phoneValidationError),
    };
  }

  const submitOrder = deps.submitOrder ?? placeOrder;
  // Throw on a failed refresh so "could not verify" (null) stays distinct from
  // a verified-but-empty config. The pre-fix default swallowed failures into an
  // empty config, which the price-mismatch recovery below then treated as proof
  // the menu had genuinely changed and wiped the cart.
  const loadMenuConfig = deps.loadMenuConfig
    ?? (() => fetchPublicMenuConfig(fetch, { bypassCache: true, throwOnError: true }).catch(() => null));
  const now = (deps.now ?? (() => new Date()))();
  const generateKey = deps.generateIdempotencyKey ?? newIdempotencyKey;

  let total = input.total;
  const timeStr = localStamp(now);
  const posSale = isPosSale(input.isStaff, input.orderType);
  const statuses = statusesFor(input.isStaff, input.paymentMethod, input.orderType);
  let docId = input.pendingDocId;
  let orderNumber = input.pendingNumber ?? orderNumberFor(now);

  const order: Order = {
    orderId: orderNumber,
    items: orderItems(input.items),
    totalAmount: total,
    timestamp: now,
    dateLabel: phtDateLabel(now),
    type: input.orderType,
    entryType: statuses.entryType,
    customerName: name,
    customerPhone: phone,
    customerAddress: sliceCodeUnits(address, 300),
    lat: delivery ? input.lat : null,
    lng: delivery ? input.lng : null,
    deliveryFee: 0,
    totalDistance: delivery ? input.distance : 0,
    paymentMethod: input.paymentMethod,
    paymentStatus: statuses.paymentStatus,
    status: statuses.status,
    ...(input.fees.length ? { fees: input.fees } : {}),
  };

  let errorCode: string | undefined;
  let errorMessage: string | undefined;
  let serverItems: OrderItem[] | undefined;
  let serverFees: OrderFee[] = input.fees;
  let statusToken: string | undefined;
  let serverCustomerName: string | undefined;
  let serverCustomerPhone: string | undefined;
  let serverCustomerAddress: string | undefined;
  let serverTimestampMs: number | undefined;

  {
    // Always call placeOrder — including a GCash retry that already has a
    // pending doc. With the same idempotency key + cart, the server dedupes
    // to the existing order and persists corrected name/phone/address
    // (while Pending), so edits made after a failed payment attempt reach
    // the kitchen instead of being silently discarded. A changed cart
    // mints a new key below, exactly as the Cash path already did.
    let key = input.idempotencyKey;
    if (!key || input.pendingCart !== input.cartKey) {
      // generateKey throws when no CSPRNG exists (fail-closed): persist nothing
      // and return a retry instead of letting the exception strand checkout.
      try {
        key = generateKey();
      } catch {
        return { kind: 'retry', message: 'We could not save your order. Please check the connection and try again.', clearPending: false };
      }
      input.onIdempotencyKey?.(key, input.cartKey);
    }
    const result = await submitOrder(order, key);
    docId = result.docId;
    errorCode = result.errorCode;
    errorMessage = result.errorMessage;
    if (result.orderId) orderNumber = result.orderId;
    if (result.statusToken) statusToken = result.statusToken;
    if (typeof result.totalAmount === 'number') total = result.totalAmount;
    serverItems = result.items;
    if (result.fees) serverFees = result.fees;
    if (result.customerName) serverCustomerName = result.customerName;
    if (result.customerPhone) serverCustomerPhone = result.customerPhone;
    if (result.customerAddress) serverCustomerAddress = result.customerAddress;
    if (typeof result.timestampMs === 'number' && Number.isFinite(result.timestampMs)) {
      serverTimestampMs = result.timestampMs;
    }
  }

  if (docId === null) {
    let menuVerified = false;
    if (errorCode === 'failed-precondition' || errorCode === 'invalid-argument') {
      let liveConfig: MenuConfigData | null = null;
      try {
        liveConfig = await loadMenuConfig();
      } catch {
        liveConfig = null;
      }
      menuVerified = liveConfig !== null;
      if (liveConfig) {
        const synced = syncCartWithOverrides(input.items, input.catalogItems, liveConfig.items, liveConfig.customItems);
        if (synced.removedNames.length > 0 || synced.priceChangedCount > 0 || synced.renamedCount > 0) {
          const message = synced.removedNames.length > 0
            ? `Removed out-of-stock item(s): ${synced.removedNames.join(', ')}. Please review your cart and tap again.`
            : 'Menu prices updated — your cart has been refreshed. Please review and tap again.';
          return { kind: 'cart-refreshed', updatedItems: synced.updated, message, clearPending: true };
        }
      }
      if (errorCode === 'failed-precondition' && errorMessage) {
        return { kind: 'retry', message: errorMessage, clearPending: false };
      }
    }
    if (errorCode === 'already-exists') {
      return {
        kind: 'retry',
        message: 'Your order changed since the last attempt. Please tap again to submit.',
        clearPending: true,
      };
    }
    if (errorCode === 'resource-exhausted') {
      return {
        kind: 'retry',
        message: 'Too many orders submitted right now. Please wait a moment and try again.',
        clearPending: false,
      };
    }
    if (errorCode === 'invalid-argument') {
      // Exact server wording the shopper can act on (order ceiling, fee rules,
      // phone, pin). Price and variant wording is handled below with the cart
      // resync, so those stay out of this pass-through.
      if (errorMessage && SAFE_SERVER_MESSAGE.test(errorMessage)) {
        return { kind: 'retry', message: errorMessage, clearPending: false };
      }
      // A price or variant mismatch means the deployed menu moved under a stale
      // kiosk bundle. The name/phone copy sends the customer in circles; the only
      // recovery is to drop the stale cart and pick again — but only when the
      // live menu was actually verified. If the refresh itself failed, the
      // mismatch may just be a stale cached price (e.g. an override the client
      // never loaded), so keep the cart and ask for a retry once connected.
      if (/price mismatch|invalid variant|unknown item/i.test(errorMessage ?? '')) {
        if (!menuVerified) {
          return {
            kind: 'retry',
            message: 'We could not verify the latest menu prices. Please check your connection and try again — your cart is unchanged.',
            clearPending: false,
          };
        }
        return {
          kind: 'retry',
          message: 'The menu changed while you were ordering. Please pick your items again.',
          clearPending: true,
          resetCart: true,
        };
      }
      return {
        kind: 'retry',
        message: 'Please check your name, phone number, and delivery address (max 300 characters) and try again.',
        clearPending: false,
      };
    }
    return {
      kind: 'retry',
      message: 'We could not save your order. Please check the connection and try again.',
      clearPending: false,
    };
  }

  const receiptItems = serverItems?.length ? serverItems : order.items;
  // Prefer the server's contact details when present: on an idempotent retry
  // they are what the kitchen stored (including a just-persisted correction),
  // which may differ from what this form submit carried.
  const receiptCustomerName = serverCustomerName ?? name;
  const receiptCustomerPhone = serverCustomerPhone ?? phone;
  const receipt: Receipt = {
    orderNumber,
    customerName: receiptCustomerName,
    customerAddress: serverCustomerAddress ?? address,
    customerPhone: receiptCustomerPhone,
    items: receiptItems,
    total,
    timeStr: serverTimestampMs !== undefined ? phtStamp(serverTimestampMs) : timeStr,
    ...(serverTimestampMs !== undefined ? { serverTimeMs: serverTimestampMs } : {}),
    isWalkIn: order.type === 'Walk-In',
    orderType: order.type,
    ...(serverFees.length ? { fees: serverFees } : {}),
    ...(docId && statusToken ? { docId, statusToken } : {}),
  };

  if (order.paymentMethod === 'GCash' && !posSale) {
    // Online payment covers food only. The server re-prices the persisted
    // items and rejects a checkout whose client amount differs, so the food
    // total snapshotted here is exactly what the GCash screen shows and what
    // PayMongo charges. The receipt total stays fee-inclusive.
    const foodTotal = receiptItems.reduce((sum, i) => sum + i.price * i.quantity, 0);
    const pending: PendingPayment = {
      orderDocId: docId,
      orderId: orderNumber,
      amount: foodTotal,
      items: receiptItems,
      customerName: receiptCustomerName,
      customerPhone: receiptCustomerPhone,
      receipt,
      // The server's checkout callables require this token (P2-3) — the
      // receipt object above carries it too, but keep the handoff explicit
      // so the GCash page never has to dig into the receipt shape.
      ...(statusToken ? { statusToken } : {}),
    };
    return { kind: 'needs-payment', docId, orderNumber, cartKey: input.cartKey, pending };
  }

  return { kind: 'placed', receipt };
}
