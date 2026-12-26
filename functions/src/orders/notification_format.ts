import * as logger from 'firebase-functions/logger';
import { escapeMd } from '../telegram_api';
import { feesTotalOf, normalizeStoredFees } from './fees';

const MAX_MAP_IMAGE_BYTES = 5 * 1024 * 1024;

export const itemLines = (items: any[]): string =>
  items
    .map((i: any) => {
      const variantText = i.variant?.length > 0 ? ` \\(${escapeMd(i.variant)}\\)` : '';
      return `  • ${escapeMd(i.quantity)}x ${escapeMd(i.name)}${variantText} — ₱${escapeMd((i.price * i.quantity).toString())}`;
    })
    .join('\n');

export interface OrderNotificationData {
  orderNumber: string;
  customerName: string;
  customerAddress?: string;
  customerPhone?: string;
  items: Array<{ name: string; variant?: string; price: number; quantity: number }>;
  total: number;
  timeStr?: string;
  orderType: string;
  deliveryFee?: number;
  /** Staff-added manual charges already included in `total` (delivery fee, packaging, …). */
  fees?: Array<{ label: string; amount: number }>;
  feesTotal?: number;
  paymentMethod?: string;
  paymentStatus?: string;
  lat?: number | null;
  lng?: number | null;
}

/** Food-only total: `total` minus the staff fees already included in it. */
export function foodTotalOf(data: OrderNotificationData): number {
  const feesTotal = data.feesTotal
    ?? (data.fees ?? []).reduce((sum, fee) => sum + (Number.isFinite(fee.amount) ? fee.amount : 0), 0);
  return Math.max(0, data.total - (feesTotal > 0 ? feesTotal : 0));
}

/** True when staff already priced a delivery fee, so the rider line must not also claim one. */
export function hasDeliveryFee(data: OrderNotificationData): boolean {
  return (data.fees ?? []).some((fee) => fee.label.toLowerCase().includes('delivery'));
}

/** Universal Google Maps navigation URL for turn-by-turn directions. */
export function getGoogleMapsNavigationUrl(lat: number, lng: number): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
}

export function formatOrderNotification(data: OrderNotificationData): string {
  const isWalkIn = data.orderType === 'Walk-In';
  const isPickup = data.orderType === 'Pickup';
  const isDelivery = data.orderType === 'Delivery';
  const lines = itemLines(data.items);

  return isWalkIn
    ? [
      `🔔 *WALK\\-IN ORDER — ${escapeMd(data.orderNumber)}*`,
      `🏪 *Type:* Walk\\-In  \\[STAFF ENTRY\\]`,
      '',
      `👤 *Name:* ${escapeMd(data.customerName)}`,
      `📞 *Phone:* ${escapeMd(data.customerPhone || '')}`,
      '',
      `🛒 *Items:*`,
      lines,
      '',
      `💳 *Payment:* ${escapeMd(data.paymentMethod || 'Cash')}  \\-  ✅ *${escapeMd(data.paymentStatus || 'PAID')}*`,
      ...(data.fees ?? []).map((fee) => `➕ *${escapeMd(fee.label)}:* ₱*${escapeMd(fee.amount.toString())}*`),
      '',
      `💰 *TOTAL:* ₱*${escapeMd(data.total.toString())}*`,
      `🕐 *Time:* ${escapeMd(data.timeStr || '')}`,
      '',
      `✅ _Walk\\-in complete — paid at POS\\._`,
    ].join('\n')
    : [
      `🔔 *NEW ORDER — ${escapeMd(data.orderNumber)}*`,
      `${isPickup ? '🏪' : isDelivery ? '🛵' : '📋'} *Type:* ${escapeMd(data.orderType || '')}`,
      '',
      `👤 *Name:* ${escapeMd(data.customerName)}`,
      ...(isDelivery ? [`📍 *Address:* ${escapeMd(data.customerAddress || '')}`] : []),
      ...(isDelivery && data.lat != null && data.lng != null
        ? [`🗺 [Get Directions on Google Maps](${getGoogleMapsNavigationUrl(data.lat, data.lng)})`]
        : []),
      `📞 *Phone:* ${escapeMd(data.customerPhone || '')}`,
      '',
      `🛒 *Items:*`,
      lines,
      '',
      ...(isDelivery && !hasDeliveryFee(data) ? ['🚚 *Delivery Fee:* Confirmed by rider; charged separately'] : []),
      ...(data.fees ?? []).map((fee) => `➕ *${escapeMd(fee.label)}:* ₱*${escapeMd(fee.amount.toString())}*`),
      `💳 *Payment Method:* ${escapeMd(data.paymentMethod || 'Cash')}`,
      `📝 *Payment Status:* ${escapeMd(data.paymentStatus || 'NOT PAID')}${data.paymentStatus === 'AWAITING_PAYMENT' ? ' \\(GCash\\)' : ''}`,
      '',
      `💰 *${isDelivery ? 'FOOD TOTAL' : 'TOTAL'}:* ₱*${escapeMd((isDelivery ? foodTotalOf(data) : data.total).toString())}*`,
      `🕐 *Time:* ${escapeMd(data.timeStr || '')}`,
      '',
      `✅ _Please prepare this order\\!_`,
    ].join('\n');
}

function truncateField(value: string | null | undefined, maxChars: number): string {
  const s = String(value ?? '').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** Concise summary caption for photos when the full receipt exceeds Telegram's 1024-char caption limit. */
export function formatDeliverySummaryCaption(data: OrderNotificationData): string {
  const build = (addrMax: number) => [
    `🔔 *NEW DELIVERY — ${escapeMd(truncateField(data.orderNumber, 40))}*`,
    `🛵 *Type:* Delivery`,
    '',
    `👤 *Name:* ${escapeMd(truncateField(data.customerName, 80))}`,
    `📍 *Address:* ${escapeMd(truncateField(data.customerAddress, addrMax))}`,
    `📞 *Phone:* ${escapeMd(truncateField(data.customerPhone, 32))}`,
    '',
    `💰 *FOOD TOTAL:* ₱*${escapeMd(foodTotalOf(data).toString())}*`,
    `💳 *Payment:* ${escapeMd(data.paymentMethod || 'Cash')}  \\-  *${escapeMd(data.paymentStatus || 'NOT PAID')}*`,
    `🕐 *Time:* ${escapeMd(truncateField(data.timeStr, 40))}`,
    '',
    `📋 _Full itemized list sent below\\._`,
  ].join('\n');

  let caption = build(240);
  if (caption.length > 1024) caption = build(100);
  if (caption.length > 1024) caption = build(40);
  return caption;
}

/** Generates Google Static Maps URL in hybrid mode (satellite imagery + road names). */
export function getGoogleStaticMapUrl(lat: number, lng: number, apiKey: string): string {
  const params = new URLSearchParams({
    center: `${lat},${lng}`,
    zoom: '17',
    size: '600x400',
    scale: '2',
    maptype: 'hybrid',
    markers: `color:red|${lat},${lng}`,
    key: apiKey,
  });
  return `https://maps.googleapis.com/maps/api/staticmap?${params.toString()}`;
}

/** Fallback: Generates MapTiler Static Map URL. */
export function getMapTilerStaticMapUrl(lat: number, lng: number, apiKey: string): string {
  return `https://api.maptiler.com/maps/streets-v2/static/${lng},${lat},17/600x400@2x.png?key=${encodeURIComponent(apiKey.trim())}&markers=${lng},${lat}`;
}

/** Strips sensitive query parameters (e.g. API keys) from error strings before logging. */
export function redactUrlSecrets(text: string): string {
  return text.replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, '$1[REDACTED]');
}

/** Safely fetches a static map image buffer with an abort timeout. Returns null on failure. */
export async function fetchMapImage(url: string, timeoutMs = 3000): Promise<Buffer | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      logger.warn(`Static map fetch failed: status ${res.status} (${res.statusText})`);
      return null;
    }
    const contentType = res.headers?.get?.('content-type')?.toLowerCase() ?? '';
    if (!contentType.startsWith('image/')) {
      logger.warn(`Static map fetch rejected unexpected content-type: ${contentType || 'missing'}`);
      return null;
    }
    const contentLength = Number(res.headers?.get?.('content-length') ?? '');
    if (Number.isFinite(contentLength) && contentLength > MAX_MAP_IMAGE_BYTES) {
      logger.warn(`Static map fetch rejected oversized content-length: ${contentLength}`);
      return null;
    }
    // Stream the body and abort as soon as it exceeds the cap: a chunked
    // response without content-length must not buffer unbounded bytes
    // before the size guard runs.
    if (!res.body) {
      logger.warn('Static map fetch rejected: missing response body');
      return null;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_MAP_IMAGE_BYTES) {
        logger.warn(`Static map fetch rejected oversized streamed body: ${totalBytes}`);
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    if (totalBytes === 0) {
      logger.warn('Static map fetch rejected invalid payload size: 0');
      return null;
    }
    return Buffer.concat(chunks, totalBytes);
  } catch (err: any) {
    const rawMsg = typeof err?.message === 'string' && err.message ? err.message : String(err || 'unknown');
    logger.warn(`Error fetching static map image: ${redactUrlSecrets(rawMsg)}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Formats the Telegram MarkdownV2 payment confirmation (or refund-review) alert. */
export function formatPaymentConfirmedMessage(
  data: Record<string, any>,
  fallbackOrderLabel: string,
  paidAtPht: string,
): string {
  const wasCancelled = data.status === 'Cancelled';
  // PayMongo charges the food-only verifiedTotal; totalAmount also carries
  // staff fees added after checkout, which the customer never paid online.
  // Legacy fee-carrying orders without verifiedTotal derive food-only as
  // totalAmount minus stored fees, mirroring expectedPaidAmountPhp — the
  // same orders that now settle food-only must not display fee-inclusive.
  const verifiedTotal = Number(data.verifiedTotal);
  const totalAmount = Number(data.totalAmount);
  const feesTotal = feesTotalOf(normalizeStoredFees(data.fees));
  const foodOnly = feesTotal > 0 && Number.isFinite(totalAmount) ? totalAmount - feesTotal : NaN;
  const amount = Number.isFinite(verifiedTotal) && verifiedTotal > 0
    ? verifiedTotal
    : (Number.isFinite(foodOnly) && foodOnly > 0 ? foodOnly : (data.totalAmount || 0));
  return [
    wasCancelled ? `⚠️ *PAYMENT RECEIVED FOR CANCELLED ORDER*` : `✅ *PAYMENT CONFIRMED*`,
    `📄 *Order:* ${escapeMd(String(data.orderId || fallbackOrderLabel))}`,
    `👤 *Customer:* ${escapeMd(String(data.customerName || ''))}`,
    `💰 *Amount:* \u20B1${escapeMd(String(amount))}`,
    `💳 *Payment:* GCash via PayMongo`,
    `📦 *Type:* ${escapeMd(String(data.type || ''))}`,
    `🕐 *Paid at:* ${escapeMd(paidAtPht)}`,
    ...(wasCancelled ? [`🚨 *Action needed:* Order was already Cancelled — do not prepare; review for refund\\.`] : []),
  ].join('\n');
}
