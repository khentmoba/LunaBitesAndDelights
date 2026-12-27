import { initializeApp } from 'firebase-admin/app';
import { setGlobalOptions } from 'firebase-functions/v2/options';

initializeApp();
setGlobalOptions({ maxInstances: 10 });

export { telegramToken, telegramChatIds, paymongoSecret, paymongoWebhookSecret, googleMapsApiKey } from './secrets';

export { dailySalesReport } from './reporting/daily_report';
export { triggerManualReport } from './reporting/manual_report';
export { verifyStaff, updateStaffPin } from './auth/verify_staff';
export { sendOrderNotification, reconcileOrderNotifications } from './orders/send_notification';
export { placeOrder } from './orders/place_order';
export { getOrderStatus } from './orders/order_status';
export { getActiveOrders, updateOrderStatus } from './orders/kds';
export { updateOrderFees } from './orders/fees';
export { onOrderWritten } from './orders/derived';
export { expireStaleUnpaidOrders } from './orders/expire_unpaid';
export { getSalesAnalytics } from './reporting/analytics';
export { getLifetimeSalesReport } from './reporting/lifetime_report';
export { createCheckoutSession } from './payments/create_checkout';
export { verifyCheckoutPayment } from './payments/verify_payment';
export { paymongoWebhook } from './payments/webhook';
export { getPaymentExceptions, resolvePaymentException } from './payments/payment_exceptions';
export { submitFeedback, getCustomerFeedback, updateFeedbackStatus, reconcileFeedbackTelegram } from './feedback/notes';
export {
  updateMenuOverride,
  saveCustomMenuItem,
  deleteCustomMenuItem,
} from './menu/overrides';
