// Deep checkout submit pipeline: owns validation order, idempotency-key
// lifecycle, placeOrder error taxonomy, live menu re-sync, and receipt/payment
// handoff behind one typed outcome union.
import type { MenuItem } from '../data/menu.ts';
import type { CartItem } from './cart.ts';
import type { OrderFee } from './fees.ts';
import type { PendingPayment, Receipt } from './handoff.ts';
import {
  fetchMenuConfig,
  syncCartWithOverrides,
  type MenuConfigData,
} from './menu-overrides.ts';
import {
  localStamp,
  newIdempotencyKey,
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
  if (!validationError && delivery && address.length === 0) {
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
    ?? (() => fetchMenuConfig(fetch, undefined, { bypassCache: true, throwOnError: true }).catch(() => null));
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
    customerAddress: address.slice(0, 300),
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

  if (docId === null || input.paymentMethod !== 'GCash' || posSale) {
    let key = input.idempotencyKey;
    if (!key || input.pendingCart !== input.cartKey) {
      key = generateKey();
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
  const receipt: Receipt = {
    orderNumber,
    customerName: name,
    customerAddress: address,
    customerPhone: phone,
    items: receiptItems,
    total,
    timeStr,
    isWalkIn: order.type === 'Walk-In',
    orderType: order.type,
    ...(serverFees.length ? { fees: serverFees } : {}),
    ...(docId && statusToken ? { docId, statusToken } : {}),
  };

  if (order.paymentMethod === 'GCash' && !posSale) {
    // Online payment covers food only: `createCheckoutSession` requires the
    // client amount to equal the re-priced food total, while the receipt total
    // stays fee-inclusive. Sending the fee-inclusive total would reject every
    // fee-carrying GCash order as an amount mismatch.
    const foodTotal = receiptItems.reduce((sum, i) => sum + i.price * i.quantity, 0);
    const pending: PendingPayment = {
      orderDocId: docId,
      orderId: orderNumber,
      amount: foodTotal,
      items: receiptItems,
      customerName: name,
      customerPhone: phone,
      receipt,
    };
    return { kind: 'needs-payment', docId, orderNumber, cartKey: input.cartKey, pending };
  }

  return { kind: 'placed', receipt };
}
