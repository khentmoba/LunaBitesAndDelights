// The hosts a PayMongo checkout may live on (SECURITY.md #15).
const ALLOWED = ['paymongo.com', 'gcash.com', 'paymaya.com', 'maya.ph'];

/** True for an https URL on an allowed payment host or one of its subdomains. */
export function isPaymentUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  return ALLOWED.some((a) => host === a || host.endsWith(`.${a}`));
}

/** Validates a `createCheckoutSession` response before entering the ready state. */
/**
 * Server-authored `createCheckoutSession` refusals that mean the persisted
 * order itself is stale — prices/variants moved, the order was completed or
 * cancelled, the session expired, or GCash is switched off. Retrying the
 * same snapshot can never succeed, so the GCash page bounces to checkout
 * (clearing pending) instead of offering RETRY. Matching is case-insensitive
 * because the callable framework surfaces the server message with varying
 * casing; `Order is already paid` is deliberately absent (alreadyPaid
 * succeeds to the receipt, and clearing a paid order's pending state on an
 * error path would risk a duplicate next to the settled one).
 */
const STALE_ORDER_RE =
  /menu prices changed|persisted order total mismatch|payment session has expired|unknown item|price mismatch|invalid variant|invalid items|invalid quantity|order not found|order is (?:already completed|cancelled)|gcash payment is not available yet|please pay with cash|checkout session is only available for gcash orders/i;

export function isStaleCheckoutOrderError(message: string): boolean {
  return STALE_ORDER_RE.test(message);
}

export function parseCheckoutSessionResponse(
  data: { checkoutUrl?: unknown; checkoutSessionId?: unknown } | null | undefined,
): { checkoutUrl: string; sessionId: string } {
  const checkoutUrl = typeof data?.checkoutUrl === 'string' ? data.checkoutUrl.trim() : '';
  if (!isPaymentUrl(checkoutUrl)) {
    throw new Error('The payment link is not a PayMongo page.');
  }
  const sessionId = typeof data?.checkoutSessionId === 'string' ? data.checkoutSessionId.trim() : '';
  if (!sessionId) {
    throw new Error('Payment session could not be initialized. Please retry.');
  }
  return { checkoutUrl, sessionId };
}
