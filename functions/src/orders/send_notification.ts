import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore, Timestamp, Firestore } from 'firebase-admin/firestore';
import { sendToAll, sendPhotoToAll, isPermanentTelegramError, hasTelegramConfig, telegramWorstCaseSendMs } from '../telegram_api';
import { telegramToken, telegramChatIds, googleMapsApiKey } from '../secrets';
import * as logger from 'firebase-functions/logger';
import { ALNUM_DOC_ID, cleanStr, requireStaffAsync } from '../util/security';
import { finiteNumber } from '../util';
import { isOrderVisibleInKds } from './kds';
import { matchesIdempotentOrderDocId } from './idempotency';
import {
  fetchMapImage,
  formatDeliverySummaryCaption,
  formatOrderNotification,
  formatPaymentConfirmedMessage,
  getGoogleMapsNavigationUrl,
  getGoogleStaticMapUrl,
  getMapTilerStaticMapUrl,
  itemLines,
  redactUrlSecrets,
  type OrderNotificationData,
} from './notification_format';

export {
  fetchMapImage,
  formatDeliverySummaryCaption,
  formatOrderNotification,
  getGoogleMapsNavigationUrl,
  getGoogleStaticMapUrl,
  getMapTilerStaticMapUrl,
  itemLines,
  redactUrlSecrets,
  type OrderNotificationData,
};

/** Default retry schedule for post-send persist writes (matches the
 *  order-notification path's [0, 250, 500, 1000] ms). */
export const TELEGRAM_PERSIST_BACKOFF_MS: readonly number[] = [0, 250, 500, 1000];

/**
 * Retries a post-side-effect doc write with backoff; returns true on the
 * first success. EVERY write that records who already received a Telegram
 * message must go through this — a single-shot write is a duplicate-send
 * hole if a short Firestore blip spans it (audit F1, review D1). Shared by
 * the order-notification, daily-report, and manual-report paths (the
 * feedback path has its own equivalent in feedback/notes.ts).
 */
export async function persistDocWithBackoff(
  ref: { set: (data: Record<string, unknown>, options?: { merge?: boolean }) => Promise<unknown> },
  payload: Record<string, unknown>,
  backoffMs: readonly number[] = TELEGRAM_PERSIST_BACKOFF_MS,
): Promise<boolean> {
  const delays = backoffMs.length > 0 ? backoffMs : [0];
  for (const delay of delays) {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      await ref.set(payload, { merge: true });
      return true;
    } catch {
      // Fall through to the next backoff attempt.
    }
  }
  return false;
}

/** Persists the photoSent side effect with backoff (never single-shot). */
export async function persistPhotoSent(persist: () => Promise<unknown>, orderNumber: unknown): Promise<boolean> {
  const delays = TELEGRAM_PERSIST_BACKOFF_MS;
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) await new Promise((resolve) => setTimeout(resolve, delays[i]));
    try {
      await persist();
      return true;
    } catch (e) {
      if (i === delays.length - 1) {
        logger.warn(`Could not persist photoSent for ${orderNumber}`, e);
      }
    }
  }
  return false;
}

const ORDER_NOTIF_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const ORDER_TYPES = ['Walk-In', 'Pickup', 'Delivery', 'Others'];
const MAX_ITEMS = 50;

function resolveStaticMapUrl(lat: number, lng: number): string | null {
  let gmapKey = '';
  try {
    gmapKey = googleMapsApiKey.value().trim();
  } catch {
    gmapKey = '';
  }
  gmapKey ||= (process.env.GOOGLE_MAPS_API_KEY || '').trim();
  if (gmapKey) return getGoogleStaticMapUrl(lat, lng, gmapKey);
  const maptilerKey = (process.env.MAPTILER_KEY || '').trim();
  return maptilerKey ? getMapTilerStaticMapUrl(lat, lng, maptilerKey) : null;
}

export async function sendDeliveryNotification(
  data: OrderNotificationData,
  message: string,
  lat: number,
  lng: number,
  photoAlreadySent = false,
  onPhotoSent?: () => Promise<void>,
  skipChatIds: string[] = [],
): Promise<string[]> {
  if (photoAlreadySent) {
    const res = await sendToAll(message, { skipChatIds });
    return res.deliveredChatIds;
  }
  const replyMarkup = {
    inline_keyboard: [[{ text: '📍 Open in Google Maps 🧭', url: getGoogleMapsNavigationUrl(lat, lng) }]],
  };
  const mapUrl = resolveStaticMapUrl(lat, lng);
  const isSplitMode = message.length > 1024;
  let sentSplitPhoto = false;
  let photoDelivered: string[] = [];
  if (mapUrl) {
    try {
      const imageBuffer = await fetchMapImage(mapUrl);
      if (imageBuffer) {
        if (!isSplitMode) {
          const res = await sendPhotoToAll(imageBuffer, message, { reply_markup: replyMarkup, skipChatIds });
          // Persist the side effect before returning: if the notification-state
          // write that follows fails, the reconciler must not re-send the photo.
          if (onPhotoSent) {
            await persistPhotoSent(onPhotoSent, data.orderNumber);
          }
          return res.deliveredChatIds;
        }
        const summaryCaption = formatDeliverySummaryCaption(data);
        const photoRes = await sendPhotoToAll(imageBuffer, summaryCaption, { reply_markup: replyMarkup, skipChatIds });
        sentSplitPhoto = true;
        photoDelivered = photoRes.deliveredChatIds;
        if (onPhotoSent) {
          await persistPhotoSent(onPhotoSent, data.orderNumber);
        }
      }
    } catch (photoError: any) {
      // Partial photo delivery (summary caption or full message): those
      // chats still need the text leg now, so they are NOT added to this
      // call's skip set. They join the delivered set only if the text leg
      // reaches them.
      if (Array.isArray(photoError?.deliveredChatIds)) {
        photoDelivered = photoError.deliveredChatIds;
      }
      // Split mode: some chats already hold the summary photo. Persist
      // photoSent so a retry sends them text only (`photoAlreadySent`
      // branch) instead of resending the photo or — worse — treating them
      // as fully delivered when the text leg then fails.
      if (isSplitMode && photoDelivered.length > 0) {
        sentSplitPhoto = true;
        if (onPhotoSent) {
          await persistPhotoSent(onPhotoSent, data.orderNumber);
        }
      }
      logger.warn(`Photo delivery failed for ${data.orderNumber}, falling back to text`, photoError);
    }
  }
  if (sentSplitPhoto) {
    // Text leg still goes to every chat (the photo carried only the summary
    // caption). On success the photo recipients are part of the delivered
    // set. On failure they must NOT be merged into `deliveredChatIds`:
    // they hold only the summary photo, not the itemized text, and marking
    // them delivered makes the retry skip them (photoAlreadySent branch)
    // so the text is lost forever. `photoSent` was persisted above, so the
    // retry resends text only to exactly those chats.
    try {
      const res = await sendToAll(message, { skipChatIds });
      return Array.from(new Set([...photoDelivered, ...res.deliveredChatIds]));
    } catch (textErr: any) {
      // Rethrow untouched: `textErr.deliveredChatIds` holds only chats the
      // text leg reached this attempt. Photo-only chats stay undelivered
      // (but photoSent-persisted) so the retry's photoAlreadySent branch
      // sends them the itemized text instead of skipping them forever.
      throw textErr;
    }
  }
  // Photo-failed chats still get the text now; only pre-recorded skips apply.
  const mergedSkip = [...skipChatIds];
  try {
    const res = await sendToAll(message, { reply_markup: replyMarkup, skipChatIds: mergedSkip });
    return Array.from(new Set([...photoDelivered, ...res.deliveredChatIds]));
  } catch (textErr: any) {
    if (photoDelivered.length > 0) {
      const textDelivered = Array.isArray(textErr?.deliveredChatIds) ? textErr.deliveredChatIds : [];
      textErr.deliveredChatIds = Array.from(new Set([...photoDelivered, ...textDelivered]));
    }
    throw textErr;
  }
}

/** Builds notification data strictly from the authoritative Firestore order document. */
export function notificationDataFromOrder(
  orderData: Record<string, any>,
  fallbackOrderId: string,
  timeStrOverride = '',
): OrderNotificationData {
  const orderType = ORDER_TYPES.includes(orderData.type) ? orderData.type : 'Pickup';
  const rawItems = Array.isArray(orderData.items) ? orderData.items : [];
  const items = rawItems.slice(0, MAX_ITEMS).map((i: any) => {
    const rawPrice = finiteNumber(i?.price);
    const rawQty = finiteNumber(i?.quantity ?? i?.qty);
    return {
      name: String(i?.name || 'Unknown').slice(0, 120),
      variant: String(i?.variant || '').slice(0, 120),
      price: rawPrice > 0 ? rawPrice : 0,
      quantity: rawQty > 0 ? rawQty : 1,
    };
  });
  const lat = typeof orderData.lat === 'number' && Number.isFinite(orderData.lat) && Math.abs(orderData.lat) <= 90
    ? orderData.lat
    : null;
  const lng = typeof orderData.lng === 'number' && Number.isFinite(orderData.lng) && Math.abs(orderData.lng) <= 180
    ? orderData.lng
    : null;

  let timeStr = timeStrOverride;
  if (!timeStr) {
    const rawTs = orderData.timestamp;
    const d = typeof rawTs?.toDate === 'function' ? rawTs.toDate() : new Date();
    const pht = new Date(d.getTime() + 8 * 3600_000);
    const two = (n: number) => String(n).padStart(2, '0');
    timeStr = `${pht.getUTCFullYear()}-${two(pht.getUTCMonth() + 1)}-${two(pht.getUTCDate())}  ${two(pht.getUTCHours())}:${two(pht.getUTCMinutes())}`;
  }

  const total = finiteNumber(orderData.totalAmount);
  const deliveryFee = finiteNumber(orderData.deliveryFee);

  // Staff fees already included in totalAmount (set by applyOrderFees). Read
  // defensively like normalizeStoredFees: a hand-edited doc must not crash a retry.
  const fees = (Array.isArray(orderData.fees) ? orderData.fees : [])
    .slice(0, 8)
    .flatMap((entry: any) => {
      if (!entry || typeof entry !== 'object') return [];
      const label = String(entry.label || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      const amount = finiteNumber(entry.amount);
      return label && Number.isInteger(amount) && amount > 0 ? [{ label, amount }] : [];
    });
  const storedFeesTotal = finiteNumber(orderData.feesTotal);
  const feesTotal = storedFeesTotal > 0
    ? storedFeesTotal
    : fees.reduce((sum, fee) => sum + fee.amount, 0);

  return {
    orderNumber: String(orderData.orderId || fallbackOrderId),
    customerName: String(orderData.customerName || ''),
    customerAddress: String(orderData.customerAddress || ''),
    customerPhone: String(orderData.customerPhone || ''),
    items,
    total: total > 0 ? total : 0,
    timeStr,
    orderType,
    deliveryFee: deliveryFee > 0 ? deliveryFee : 0,
    fees,
    feesTotal,
    paymentMethod: String(orderData.paymentMethod || 'Cash'),
    paymentStatus: String(orderData.paymentStatus || 'NOT PAID'),
    lat,
    lng,
  };
}

// Must exceed the worst-case delivery send (map fetch + photo + text, each up to
// 3 x 10s timeout + backoff) or the 5-minute reconciler reclaims a lease whose
// send is still running and re-delivers the alert to every chat. Kept below the
// reconciler interval so a genuinely dead lease is still reclaimable. Invariant:
// TELEGRAM_DELIVERY_BUDGET_MS < TELEGRAM_SEND_TIMEOUT_SECONDS * 1000 <
// TELEGRAM_CLAIM_TTL_MS, so an invocation that timed out and whose lease is
// still live retries as in-flight instead of overlapping a live send (R-05).
export const TELEGRAM_CLAIM_TTL_MS = 180_000;

/**
 * Worst-case wall clock for a split delivery alert (map fetch + photo send +
 * text send), with one extra timed-out request of slack per send for the
 * MarkdownV2-fallback / chat-migration retries that sit outside the counted
 * attempts. Callers that await delivery (onOrderWritten, the staff retry
 * callable) must allow more than this or the platform kills a send whose
 * Telegram side effect already landed but whose `sent` state never persisted.
 */
export const TELEGRAM_DELIVERY_BUDGET_MS = 3_000 + 2 * (telegramWorstCaseSendMs() + 10_000);

/** Function timeout (seconds) covering TELEGRAM_DELIVERY_BUDGET_MS, still below the claim TTL. */
export const TELEGRAM_SEND_TIMEOUT_SECONDS = 120;

export type ClaimStatus = 'claimed' | 'already-sent' | 'in-flight' | 'missing' | 'failed-permanent';

export const ORDER_NOTIFICATIONS_COLLECTION = 'order_notifications';

interface NotificationKindSpec {
  kind: 'order' | 'payment';
  label: string;
  sentField: string;
  statusField: string;
  claimedAtField: string;
  deliveredField: string;
  sentAtField: string;
  lastErrorField: string;
  reconcileAttemptsField: string;
  trackAttempts: boolean;
}

const ORDER_NOTIFICATION_KIND: NotificationKindSpec = {
  kind: 'order',
  label: 'Telegram',
  sentField: 'telegramSent',
  statusField: 'telegramStatus',
  claimedAtField: 'telegramClaimedAt',
  deliveredField: 'deliveredChatIds',
  sentAtField: 'sentAt',
  lastErrorField: 'lastError',
  reconcileAttemptsField: 'reconcileAttempts',
  trackAttempts: true,
};

const PAYMENT_NOTIFICATION_KIND: NotificationKindSpec = {
  kind: 'payment',
  label: 'payment',
  sentField: 'paymentNotifSent',
  statusField: 'paymentNotifStatus',
  claimedAtField: 'paymentNotifClaimedAt',
  deliveredField: 'paymentDeliveredChatIds',
  sentAtField: 'paymentNotifSentAt',
  lastErrorField: 'paymentLastError',
  reconcileAttemptsField: 'paymentReconcileAttempts',
  trackAttempts: false,
};

function evaluateClaimForKind(
  spec: NotificationKindSpec,
  current: Record<string, any> | undefined,
  nowMs = Date.now(),
): ClaimStatus {
  if (!current) return 'missing';
  if (current[spec.sentField] === true) return 'already-sent';
  if (current[spec.statusField] === 'failed_permanent') return 'failed-permanent';
  if (current[spec.statusField] === 'sending') {
    const claimedAt = current[spec.claimedAtField];
    if (typeof claimedAt === 'number' && Number.isFinite(claimedAt) && nowMs - claimedAt < TELEGRAM_CLAIM_TTL_MS) {
      return 'in-flight';
    }
  }
  return 'claimed';
}

/** Evaluates whether a notification can be claimed, was already sent, permanently failed, or is actively in-flight within TTL. */
export function evaluateNotificationClaim(
  current: Record<string, any> | undefined,
  nowMs = Date.now(),
): ClaimStatus {
  return evaluateClaimForKind(ORDER_NOTIFICATION_KIND, current, nowMs);
}

/** Returns true if a notification can be claimed (not sent, not permanently failed, and not actively claimed within TTL). */
export function canClaimNotification(current: Record<string, any> | undefined, nowMs = Date.now()): boolean {
  return evaluateNotificationClaim(current, nowMs) === 'claimed';
}

export function hasOrderNotificationState(current: Record<string, any> | undefined): boolean {
  if (!current) return false;
  return typeof current.telegramSent === 'boolean'
    || typeof current.telegramStatus === 'string'
    || typeof current.telegramClaimedAt === 'number'
    || typeof current.attempts === 'number'
    || typeof current.reconcileAttempts === 'number'
    || Array.isArray(current.deliveredChatIds)
    || current.photoSent === true;
}

/** Evaluates whether a payment confirmation/refund Telegram alert can be claimed. */
export function evaluatePaymentNotificationClaim(
  current: Record<string, any> | undefined,
  nowMs = Date.now(),
): ClaimStatus {
  return evaluateClaimForKind(PAYMENT_NOTIFICATION_KIND, current, nowMs);
}

export const RECONCILE_LOOKBACK_MS = 6 * 60 * 60 * 1000;
export const RECONCILE_MIN_AGE_MS = 30_000;
export const RECONCILE_MAX_ATTEMPTS = 72;
const SETTLED_CACHE_MAX_ENTRIES = 500;

const settledNotifsByDb = new WeakMap<object, Map<string, number>>();

function settledKey(spec: NotificationKindSpec, id: string): string {
  return `${spec.kind}:${id}`;
}

function settledCacheFor(db: object): Map<string, number> {
  let cache = settledNotifsByDb.get(db);
  if (!cache) {
    cache = new Map<string, number>();
    settledNotifsByDb.set(db, cache);
  }
  return cache;
}

function isSettledCached(spec: NotificationKindSpec, db: object, id: string, nowMs: number): boolean {
  const cache = settledNotifsByDb.get(db);
  if (!cache) return false;
  const key = settledKey(spec, id);
  const expiresAt = cache.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= nowMs) {
    cache.delete(key);
    return false;
  }
  return true;
}

function markSettled(spec: NotificationKindSpec, db: object, id: string, nowMs: number): void {
  const cache = settledCacheFor(db);
  cache.set(settledKey(spec, id), nowMs + RECONCILE_LOOKBACK_MS);
  if (cache.size <= SETTLED_CACHE_MAX_ENTRIES) return;
  for (const [k, exp] of cache) {
    if (exp <= nowMs || cache.size > SETTLED_CACHE_MAX_ENTRIES) cache.delete(k);
    if (cache.size <= SETTLED_CACHE_MAX_ENTRIES) break;
  }
}

function normalizeChatIds(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
    : [];
}

async function deliverNotificationOnce(
  spec: NotificationKindSpec,
  orderDocId: string,
  send: (ctx: {
    notifRef: FirebaseFirestore.DocumentReference;
    deliveredChatIds: string[];
    photoSent: boolean;
  }) => Promise<string[]>,
  opts: {
    forceRetry?: boolean;
    source?: 'trigger' | 'callable' | 'reconciler';
    db?: Firestore;
    persistBackoffMs?: number[];
    logLabel?: string;
  } = {},
): Promise<{ sent: boolean; alreadySent: boolean; inFlight?: boolean; permanentFailure?: boolean }> {
  const db = opts.db ?? getFirestore();
  const notifRef = db.collection(ORDER_NOTIFICATIONS_COLLECTION).doc(orderDocId);
  const nowMs = Date.now();
  const expireAt = Timestamp.fromMillis(nowMs + ORDER_NOTIF_TTL_MS);

  const { status: claimStatus, photoSent, deliveredChatIds } = await db.runTransaction<{
    status: ClaimStatus;
    photoSent: boolean;
    deliveredChatIds: string[];
  }>(async (tx) => {
    const snap = await tx.get(notifRef);
    const existing = snap.exists ? snap.data() : {};
    let status = evaluateClaimForKind(spec, existing, nowMs);
    if (status === 'failed-permanent' && opts.forceRetry) {
      status = 'claimed';
    }
    const prevDelivered = normalizeChatIds(existing?.[spec.deliveredField]);
    if (status === 'claimed') {
      const claimWrite: Record<string, unknown> = {
        [spec.statusField]: 'sending',
        [spec.claimedAtField]: nowMs,
        expireAt,
      };
      if (spec.trackAttempts) {
        const prevAttempts = typeof existing?.attempts === 'number' && Number.isFinite(existing.attempts)
          ? existing.attempts
          : 0;
        claimWrite.lastAttemptAt = nowMs;
        claimWrite.attempts = prevAttempts + 1;
      }
      if (opts.source === 'reconciler') {
        const prevReconcile = typeof existing?.[spec.reconcileAttemptsField] === 'number' &&
          Number.isFinite(existing[spec.reconcileAttemptsField])
          ? existing[spec.reconcileAttemptsField]
          : 0;
        claimWrite[spec.reconcileAttemptsField] = prevReconcile + 1;
      }
      tx.set(notifRef, claimWrite, { merge: true });
    }
    return { status, photoSent: existing?.photoSent === true, deliveredChatIds: prevDelivered };
  });

  if (claimStatus === 'in-flight') {
    return { sent: false, alreadySent: false, inFlight: true };
  }
  if (claimStatus === 'failed-permanent') {
    return { sent: false, alreadySent: false, inFlight: false, permanentFailure: true };
  }
  if (claimStatus !== 'claimed') {
    return { sent: false, alreadySent: true, inFlight: false };
  }

  const label = opts.logLabel || orderDocId;
  let newlyDelivered: string[];
  try {
    newlyDelivered = await send({ notifRef, deliveredChatIds, photoSent });
  } catch (error: any) {
    const mergedDelivered = Array.from(new Set([...deliveredChatIds, ...normalizeChatIds(error?.deliveredChatIds)]));
    const permanent = isPermanentTelegramError(error);
    // The deliveredChatIds here are the only duplicate-send guard for the
    // chats that already got the message: backoff-retry, never single-shot
    // (review D1 class). opts.persistBackoffMs may be undefined here (the
    // catch precedes its resolution) — the helper defaults to the standard
    // schedule.
    const recorded = await persistDocWithBackoff(
      notifRef,
      {
        [spec.sentField]: false,
        [spec.statusField]: permanent ? 'failed_permanent' : 'failed',
        [spec.deliveredField]: mergedDelivered,
        [spec.lastErrorField]: String(error?.message || 'unknown').slice(0, 500),
      },
      opts.persistBackoffMs,
    );
    if (!recorded) {
      logger.warn(`Could not record failed ${spec.label} notification status for ${orderDocId}`);
    }
    logger.error(`Error sending ${spec.label} notification for ${label}`, error);
    throw error;
  }

  const allDelivered = Array.from(new Set([...deliveredChatIds, ...newlyDelivered]));
  const sentPayload: Record<string, unknown> = {
    [spec.sentField]: true,
    [spec.statusField]: 'sent',
    [spec.deliveredField]: allDelivered,
    [spec.sentAtField]: Timestamp.now(),
    [spec.lastErrorField]: null,
  };
  const persistBackoffMs = opts.persistBackoffMs ?? [0, 250, 500, 1000];
  let lastPersistErr: unknown = null;
  for (let attempt = 0; attempt < persistBackoffMs.length; attempt++) {
    if (persistBackoffMs[attempt] > 0) {
      await new Promise((resolve) => setTimeout(resolve, persistBackoffMs[attempt]));
    }
    try {
      await notifRef.set(sentPayload, { merge: true });
      lastPersistErr = null;
      break;
    } catch (err) {
      lastPersistErr = err;
    }
  }
  if (lastPersistErr !== null) {
    logger.error(
      `${spec.label} notification sent for ${label} (${orderDocId}) but failed to persist sent state after ${persistBackoffMs.length} attempts`,
      { error: lastPersistErr },
    );
    // The delivered-chats write is the only thing preventing a duplicate
    // send after the lease lapses, so it must not be single-shot: a ~2s
    // Firestore blip covering every backoff attempt above must not also
    // cover this write. Retry with the same schedule before giving up.
    const recordedDelivered = await persistDocWithBackoff(
      notifRef,
      { [spec.deliveredField]: allDelivered, expireAt },
      persistBackoffMs,
    );
    if (!recordedDelivered) {
      logger.warn(`Could not record delivered ${spec.label} chats for ${orderDocId}`);
    }
  } else {
    markSettled(spec, db, orderDocId, nowMs);
  }
  return { sent: true, alreadySent: false };
}

/**
 * Atomically claims and sends the Telegram payment confirmation (or cancelled-order
 * refund-review) alert for an order, deduplicated in `order_notifications/{orderDocId}`.
 */
export async function notifyPaymentConfirmedOnce(
  orderDocId: string,
  orderData: Record<string, any>,
  opts: { db?: Firestore; persistBackoffMs?: number[]; source?: 'trigger' | 'reconciler' } = {},
): Promise<{ sent: boolean; alreadySent: boolean; inFlight?: boolean; permanentFailure?: boolean }> {
  return deliverNotificationOnce(
    PAYMENT_NOTIFICATION_KIND,
    orderDocId,
    async ({ deliveredChatIds }) => {
      const paidDate = typeof orderData.paidAt === 'string' && !Number.isNaN(Date.parse(orderData.paidAt))
        ? new Date(orderData.paidAt)
        : new Date();
      const paidAtPht = paidDate.toLocaleString('en-PH', { timeZone: 'Asia/Manila' });
      const message = formatPaymentConfirmedMessage(orderData, orderDocId, paidAtPht);
      const res = await sendToAll(message, { skipChatIds: deliveredChatIds });
      return res.deliveredChatIds;
    },
    opts,
  );
}

/**
 * Atomically claims Telegram notification delivery for an order in a separate
 * `order_notifications/{orderDocId}` collection so concurrent trigger + callable
 * invocations never double-send and claiming does not re-trigger `onOrderWritten`.
 */
export async function notifyOrderOnce(
  orderDocId: string,
  orderData: Record<string, any>,
  timeStrOverride = '',
  opts: { forceRetry?: boolean; source?: 'trigger' | 'callable' | 'reconciler'; db?: Firestore; persistBackoffMs?: number[] } = {},
): Promise<{ sent: boolean; alreadySent: boolean; inFlight?: boolean; permanentFailure?: boolean }> {
  if (orderData.telegramSent === true) {
    return { sent: false, alreadySent: true, inFlight: false };
  }
  const data = notificationDataFromOrder(orderData, orderDocId, timeStrOverride);
  return deliverNotificationOnce(
    ORDER_NOTIFICATION_KIND,
    orderDocId,
    async ({ notifRef, deliveredChatIds, photoSent }) => {
      const message = formatOrderNotification(data);
      logger.info(`Sending order notification for ${data.orderNumber} to Telegram`, {
        orderDocId,
        skipChatCount: deliveredChatIds.length,
      });
      if (data.orderType === 'Delivery' && data.lat != null && data.lng != null) {
        return sendDeliveryNotification(
          data,
          message,
          data.lat,
          data.lng,
          photoSent,
          async () => {
            await notifRef.set({ photoSent: true }, { merge: true });
          },
          deliveredChatIds,
        );
      }
      const res = await sendToAll(message, { skipChatIds: deliveredChatIds });
      return res.deliveredChatIds;
    },
    { ...opts, logLabel: data.orderNumber },
  );
}

// The scan filters already-sent docs *after* fetching, so this is the number of
// recent orders visible to a sweep, not the number it will retry. Keep it well
// above the busiest 2-hour window so unresolved orders are not starved by newer
// ones being returned first.
export const RECONCILE_BATCH_LIMIT = 200;
// Cursor-page cap for the lookback scan: on a >200-order/6h day the newest-200
// cut would starve older missed alerts, so paging reads cheap docs until this
// scanned-doc bound (the send budget below still bounds Telegram work).
export const RECONCILE_SCAN_MAX_DOCS = 1000;
const RECONCILE_CONCURRENCY = 5;

type OrderScanQuery = {
  where(field: string, op: string, value: unknown): OrderScanQuery;
  orderBy(field: string, direction?: string): OrderScanQuery;
  startAfter(doc: FirebaseFirestore.QueryDocumentSnapshot): OrderScanQuery;
  limit(n: number): OrderScanQuery;
  select(...fields: string[]): OrderScanQuery;
  get(): Promise<{ docs: FirebaseFirestore.QueryDocumentSnapshot[] }>;
};

// P1: every-5-minutes reconciler scans read only the fields the candidate
// checks and the snapshot-delivered payment message actually use, instead
// of full order docs (items, PII, coords) capped at 1,000 scanned docs per
// sweep. The orders pass re-reads each candidate fresh before delivering
// (see the deliver callback in reconcileMissedOrderNotifications), so its
// minimal list is safe; the payments pass sends from the scan snapshot, so
// its list must cover formatPaymentConfirmedMessage plus the candidate
// check. Mirrors the SUMMARY_* selects in kds.ts.
const ORDER_SCAN_FIELDS = [
  'timestamp', 'paidAt', 'status', 'paymentMethod', 'paymentStatus',
  'entryType', 'telegramSent', 'orderId',
] as const;
const PAYMENT_SCAN_FIELDS = [
  ...ORDER_SCAN_FIELDS,
  'customerName', 'verifiedTotal', 'totalAmount', 'type',
] as const;

/**
 * Pages a timestamp/paidAt desc query with a cursor until `collect` matched
 * docs are found or the scanned-doc cap is hit. Supplied `paidDocs` callers
 * skip this entirely; fakes without `startAfter` still page via `limit`.
 */
async function scanRecentOrdersPaged(
  base: OrderScanQuery,
  limit: number,
  maxScanned: number,
  collect: (doc: FirebaseFirestore.QueryDocumentSnapshot) => boolean,
): Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  const matched: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  let scanned = 0;
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  while (matched.length < limit && scanned < maxScanned) {
    const pageSize: number = Math.min(limit, maxScanned - scanned);
    const query: OrderScanQuery = cursor && typeof base.startAfter === 'function'
      ? base.startAfter(cursor).limit(pageSize)
      : base.limit(pageSize);
    const snap: { docs: FirebaseFirestore.QueryDocumentSnapshot[] } = await query.get();
    if (snap.docs.length === 0) break;
    scanned += snap.docs.length;
    for (const doc of snap.docs) {
      if (collect(doc)) {
        matched.push(doc);
        if (matched.length >= limit) break;
      }
    }
    if (snap.docs.length < pageSize || matched.length >= limit) break;
    cursor = snap.docs[snap.docs.length - 1];
  }
  return matched;
}
// Wall-clock budget for one sweep (scheduled timeout is 540s). Each failed
// send can take ~31.5s (text) to ~86s (split delivery), so an unbounded
// 200-candidate sweep at concurrency 5 could run ~1260s: the platform kill
// would lose the invocation before the payments pass ever runs. Mirrors the
// feedback sweep's FEEDBACK_RECONCILE_BUDGET_MS pattern (notes.ts).
export const RECONCILE_BUDGET_MS = 420_000;

/**
 * Runs work in bounded chunks so one slow send cannot stall the whole sweep.
 * `shouldStop`, when given, is checked before each chunk starts: once it
 * returns true no new work is started and the remaining items are deferred
 * to the next sweep (their attempt counters stay untouched).
 */
async function runBounded<T, R>(
  items: T[],
  concurrency: number,
  work: (item: T) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += concurrency) {
    if (shouldStop?.()) break;
    const chunk = items.slice(i, i + concurrency);
    // Each worker catches its own errors, so no send can reject the whole batch.
    results.push(...await Promise.all(chunk.map(work)));
  }
  return results;
}

function orderReadyTimeMs(data: Record<string, any>): number {
  const tsMs = typeof data.timestamp?.toMillis === 'function'
    ? data.timestamp.toMillis()
    : typeof data.timestamp?.toDate === 'function'
      ? data.timestamp.toDate().getTime()
      : NaN;
  const paidAtMs = typeof data.paidAt === 'string' ? Date.parse(data.paidAt) : NaN;
  if (Number.isFinite(paidAtMs) && (!Number.isFinite(tsMs) || paidAtMs > tsMs)) {
    return paidAtMs;
  }
  return Number.isFinite(tsMs) ? tsMs : 0;
}

async function reconcileNotificationBatch(
  spec: NotificationKindSpec,
  db: Firestore,
  candidates: FirebaseFirestore.QueryDocumentSnapshot[],
  checkedCount: number,
  opts: {
    nowMs: number;
    maxAttempts: number;
    concurrency: number;
    budgetMs?: number;
    clock?: () => number;
    skipBeforeClaim?: (orderDoc: FirebaseFirestore.QueryDocumentSnapshot, notifData: Record<string, any> | undefined) => boolean;
    deliver: (orderDocId: string, orderData: Record<string, any>) => Promise<{ sent: boolean }>;
  },
): Promise<{ checked: number; retried: number; sent: number; failed: number }> {
  if (candidates.length === 0) {
    return { checked: checkedCount, retried: 0, sent: 0, failed: 0 };
  }
  const clock = opts.clock ?? Date.now;
  const budgetMs = opts.budgetMs ?? RECONCILE_BUDGET_MS;
  const startedAtMs = clock();

  const notifSnaps = await db.getAll(...candidates.map((doc) =>
    db.collection(ORDER_NOTIFICATIONS_COLLECTION).doc(doc.id),
  ));

  const jobs = candidates.map((orderDoc, i) => {
    const notifData = notifSnaps[i].exists ? notifSnaps[i].data() : undefined;
    const rawAttempts = notifData?.[spec.reconcileAttemptsField];
    const priorAttempts = typeof rawAttempts === 'number' && Number.isFinite(rawAttempts) ? rawAttempts : 0;
    return { orderDoc, notifData, priorAttempts };
  }).filter(({ orderDoc, notifData, priorAttempts }) => {
    if (opts.skipBeforeClaim?.(orderDoc, notifData)) return false;
    const status = evaluateClaimForKind(spec, notifData, opts.nowMs);
    if (status === 'already-sent' || status === 'failed-permanent') {
      markSettled(spec, db, orderDoc.id, opts.nowMs);
      return false;
    }
    if (status === 'in-flight') return false;
    if (priorAttempts >= opts.maxAttempts) {
      markSettled(spec, db, orderDoc.id, opts.nowMs);
      logger.warn(`Skipping ${spec.label} reconciliation for ${orderDoc.id}: reached max attempts (${priorAttempts})`);
      return false;
    }
    return status === 'claimed' || status === 'missing';
  });

  const outcomes = await runBounded(jobs, opts.concurrency, async ({ orderDoc, priorAttempts }) => {
    const orderData = orderDoc.data();
    try {
      const res = await opts.deliver(orderDoc.id, orderData);
      return { orderDocId: orderDoc.id, orderData, priorAttempts, sent: res.sent, error: null as unknown };
    } catch (err) {
      return { orderDocId: orderDoc.id, orderData, priorAttempts, sent: false, error: err };
    }
  }, () => clock() - startedAtMs > budgetMs);
  const deferred = jobs.length - outcomes.length;
  if (deferred > 0) {
    logger.warn(`${spec.label} reconciliation: time budget exhausted; deferring ${deferred} order(s) to the next sweep`, {
      elapsedMs: clock() - startedAtMs,
      budgetMs,
      deferred,
    });
  }

  let sent = 0;
  let failed = 0;
  for (const outcome of outcomes) {
    const { orderDocId, orderData, priorAttempts, sent: wasSent, error } = outcome;
    if (error) {
      failed++;
      logger.error(`${spec.label} reconciliation failed for order ${orderData.orderId || orderDocId}`, error);
    } else if (wasSent) {
      sent++;
      logger.warn(`Reconciled missed ${spec.label} notification for order ${orderData.orderId || orderDocId}`, {
        orderDocId,
        priorReconcileAttempts: priorAttempts,
      });
    }
  }

  return { checked: checkedCount, retried: outcomes.length, sent, failed };
}

/**
 * Safety-net reconciler: scans recent kitchen-visible orders that have not yet
 * been marked `telegramSent: true` in `order_notifications` and retries delivery.
 */
export async function reconcileMissedOrderNotifications(
  db: Firestore = getFirestore(),
  opts: {
    nowMs?: number;
    lookbackMs?: number;
    minAgeMs?: number;
    maxAttempts?: number;
    limit?: number;
    concurrency?: number;
    budgetMs?: number;
    clock?: () => number;
    paidDocs?: FirebaseFirestore.QueryDocumentSnapshot[];
  } = {},
): Promise<{ checked: number; retried: number; sent: number; failed: number }> {
  if (!hasTelegramConfig()) {
    logger.warn('reconcileMissedOrderNotifications: Telegram config missing; skipping reconciliation');
    return { checked: 0, retried: 0, sent: 0, failed: 0 };
  }

  const nowMs = opts.nowMs ?? Date.now();
  const lookbackMs = opts.lookbackMs ?? RECONCILE_LOOKBACK_MS;
  const minAgeMs = opts.minAgeMs ?? RECONCILE_MIN_AGE_MS;
  const maxAttempts = opts.maxAttempts ?? RECONCILE_MAX_ATTEMPTS;
  const limit = opts.limit ?? RECONCILE_BATCH_LIMIT;
  const concurrency = Math.max(1, opts.concurrency ?? RECONCILE_CONCURRENCY);

  const cutoffMs = nowMs - lookbackMs;
  const isOrderCandidate = (doc: FirebaseFirestore.QueryDocumentSnapshot): boolean => {
    const data = doc.data();
    if (!isOrderVisibleInKds(data)) return false;
    if (data.telegramSent === true) return false;
    // Terminal orders must never be re-announced: a transient Telegram failure
    // left a failed claim behind, and `telegramSent` on the order doc is never
    // written any more, so without this the sweep would send the full
    // "please prepare" alert for food that is already done (or cancelled).
    if (data.status === 'Cancelled' || data.status === 'Completed') return false;
    const readyMs = orderReadyTimeMs(data);
    if (readyMs > 0 && nowMs - readyMs < minAgeMs) return false;
    if (isSettledCached(ORDER_NOTIFICATION_KIND, db, doc.id, nowMs)) return false;
    return true;
  };

  const suppliedPaid = opts.paidDocs;
  const [recentDocs, paidDocs] = await Promise.all([
    scanRecentOrdersPaged(
      db.collection('orders')
        .where('timestamp', '>=', Timestamp.fromMillis(cutoffMs))
        .orderBy('timestamp', 'desc')
        .select(...ORDER_SCAN_FIELDS) as OrderScanQuery,
      limit,
      RECONCILE_SCAN_MAX_DOCS,
      isOrderCandidate,
    ),
    suppliedPaid
      ? Promise.resolve(suppliedPaid.filter(isOrderCandidate))
      : scanRecentOrdersPaged(
          db.collection('orders')
            .where('paidAt', '>=', new Date(cutoffMs).toISOString())
            .orderBy('paidAt', 'desc')
            .select(...PAYMENT_SCAN_FIELDS) as OrderScanQuery,
          limit,
          RECONCILE_SCAN_MAX_DOCS,
          isOrderCandidate,
        ),
  ]);

  const seenDocs = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
  for (const doc of recentDocs) seenDocs.set(doc.id, doc);
  for (const doc of paidDocs) seenDocs.set(doc.id, doc);
  const docs = Array.from(seenDocs.values());
  const candidates = docs;

  return reconcileNotificationBatch(ORDER_NOTIFICATION_KIND, db, candidates, docs.length, {
    nowMs,
    maxAttempts,
    concurrency,
    budgetMs: opts.budgetMs,
    clock: opts.clock,
    skipBeforeClaim: (orderDoc, notifData) => {
      const terminal = orderDoc.data().status === 'Cancelled' || orderDoc.data().status === 'Completed';
      return terminal && !hasOrderNotificationState(notifData);
    },
    // Re-check terminal status at deliver time (L1): the scan-time exclusion
    // cannot see an order that completes/cancels between scan and deliver
    // (claim lookups + TTL wait in between), and `notifyOrderOnce` has no
    // terminal guard of its own. `orderData` here is the frozen scan
    // snapshot, so re-read the doc fresh before deciding; a read failure
    // falls back to the snapshot (still better than skipping a live order).
    // Returning not-sent skips the alert cleanly; the claim stays unclaimed
    // for the next sweep's terminal exclusion.
    deliver: async (orderDocId, orderData) => {
      let fresh = orderData;
      try {
        const snap = await db.collection('orders').doc(orderDocId).get();
        if (!snap.exists) {
          logger.info(`Skipping reconciliation alert for ${orderDocId}: order doc no longer exists`);
          return { sent: false };
        }
        fresh = snap.data()!;
      } catch (err) {
        // D3: the scan snapshot is now a field projection (P1) — delivering
        // from it would send a garbled empty-items/₱0 alert and mark it
        // permanently sent. Skip instead; the next 5-minute sweep retries
        // with a fresh read.
        logger.warn(`Could not re-read order ${orderDocId} before reconciliation alert; deferring to next sweep`, err);
        return { sent: false };
      }
      if (fresh.status === 'Cancelled' || fresh.status === 'Completed') {
        logger.info(`Skipping reconciliation alert for ${orderDocId}: order is already ${fresh.status}`);
        return { sent: false };
      }
      return notifyOrderOnce(orderDocId, fresh, '', { db, source: 'reconciler' });
    },
  });
}

/**
 * Payment confirmations (and cancelled-order refund reviews) are triggered by a
 * one-time PAID transition. This pass reclaims missed payment alerts from the
 * same `paidAt` scan with its own attempt counter.
 */
export async function reconcileMissedPaymentNotifications(
  db: Firestore = getFirestore(),
  opts: {
    nowMs?: number;
    lookbackMs?: number;
    minAgeMs?: number;
    maxAttempts?: number;
    limit?: number;
    concurrency?: number;
    budgetMs?: number;
    clock?: () => number;
    paidDocs?: FirebaseFirestore.QueryDocumentSnapshot[];
  } = {},
): Promise<{ checked: number; retried: number; sent: number; failed: number }> {
  if (!hasTelegramConfig()) {
    logger.warn('reconcileMissedPaymentNotifications: Telegram config missing; skipping');
    return { checked: 0, retried: 0, sent: 0, failed: 0 };
  }

  const nowMs = opts.nowMs ?? Date.now();
  const lookbackMs = opts.lookbackMs ?? RECONCILE_LOOKBACK_MS;
  const minAgeMs = opts.minAgeMs ?? RECONCILE_MIN_AGE_MS;
  const maxAttempts = opts.maxAttempts ?? RECONCILE_MAX_ATTEMPTS;
  const limit = opts.limit ?? RECONCILE_BATCH_LIMIT;
  const concurrency = Math.max(1, opts.concurrency ?? RECONCILE_CONCURRENCY);
  const cutoff = new Date(nowMs - lookbackMs).toISOString();

  const isPaymentCandidate = (doc: FirebaseFirestore.QueryDocumentSnapshot): boolean => {
    const data = doc.data();
    if (data.entryType === 'Staff') return false;
    if (String(data.paymentMethod || '').toLowerCase() !== 'gcash' || data.paymentStatus !== 'PAID') {
      return false;
    }
    const paidAtMs = typeof data.paidAt === 'string' ? Date.parse(data.paidAt) : NaN;
    if (Number.isFinite(paidAtMs) && nowMs - paidAtMs < minAgeMs) return false;
    if (isSettledCached(PAYMENT_NOTIFICATION_KIND, db, doc.id, nowMs)) return false;
    return true;
  };

  const docs = opts.paidDocs
    ? opts.paidDocs.filter(isPaymentCandidate)
    : await scanRecentOrdersPaged(
        db.collection('orders')
          .where('paidAt', '>=', cutoff)
          .orderBy('paidAt', 'desc')
          .select(...PAYMENT_SCAN_FIELDS) as OrderScanQuery,
        limit,
        RECONCILE_SCAN_MAX_DOCS,
        isPaymentCandidate,
      );

  return reconcileNotificationBatch(PAYMENT_NOTIFICATION_KIND, db, docs, docs.length, {
    nowMs,
    maxAttempts,
    concurrency,
    budgetMs: opts.budgetMs,
    clock: opts.clock,
    deliver: (orderDocId, orderData) => notifyPaymentConfirmedOnce(orderDocId, orderData, { db, source: 'reconciler' }),
  });
}

export async function runOrderNotificationReconciliation(
  db: Firestore = getFirestore(),
  opts: {
    nowMs?: number;
    budgetMs?: number;
    clock?: () => number;
    runOrders?: typeof reconcileMissedOrderNotifications;
    runPayments?: typeof reconcileMissedPaymentNotifications;
  } = {},
): Promise<{
  orders: { checked: number; retried: number; sent: number; failed: number };
  payments: { checked: number; retried: number; sent: number; failed: number };
}> {
  const nowMs = opts.nowMs ?? Date.now();
  const clock = opts.clock ?? Date.now;
  const totalBudgetMs = opts.budgetMs ?? RECONCILE_BUDGET_MS;
  const startedAtMs = clock();
  const remainingBudgetMs = () => Math.max(0, totalBudgetMs - (clock() - startedAtMs));
  const paidSnap = { docs: await scanRecentOrdersPaged(
    db.collection('orders')
      .where('paidAt', '>=', new Date(nowMs - RECONCILE_LOOKBACK_MS).toISOString())
      .orderBy('paidAt', 'desc')
      .select(...PAYMENT_SCAN_FIELDS) as OrderScanQuery,
    RECONCILE_BATCH_LIMIT,
    RECONCILE_SCAN_MAX_DOCS,
    () => true,
  ) };
  // Run sequentially so a paid order missing both alerts does not contend on
  // the same `order_notifications/{orderDocId}` document or double Telegram bursts.
  const runOrders = opts.runOrders ?? reconcileMissedOrderNotifications;
  const runPayments = opts.runPayments ?? reconcileMissedPaymentNotifications;
  const emptySummary = { checked: 0, retried: 0, sent: 0, failed: 0 };
  // The orders pass is capped at half the shared budget so a Telegram outage
  // backlog there cannot consume the whole invocation and starve the
  // payments pass; whatever the orders pass leaves unused rolls into the
  // payments pass's remaining budget. Both passes stop starting new sends
  // past their budget, so the invocation returns well before the 540s
  // platform timeout and deferred work resumes on the next 5-minute tick.
  const ordersBudgetMs = Math.min(remainingBudgetMs(), Math.floor(totalBudgetMs / 2));
  const orders = await runOrders(db, { nowMs, paidDocs: paidSnap.docs, budgetMs: ordersBudgetMs, clock }).catch((err: unknown) => {
    logger.error('Order notification reconciliation pass failed', err);
    return { ...emptySummary };
  });
  const payments = await runPayments(db, { nowMs, paidDocs: paidSnap.docs, budgetMs: remainingBudgetMs(), clock }).catch((err: unknown) => {
    logger.error('Payment notification reconciliation pass failed', err);
    return { ...emptySummary };
  });
  return { orders, payments };
}

export const reconcileOrderNotifications = onSchedule(
  {
    schedule: 'every 5 minutes',
    timeZone: 'Asia/Manila',
    memory: '256MiB',
    timeoutSeconds: 540,
    // A long sweep must not overlap the next run while a claim is live.
    maxInstances: 1,
    secrets: [telegramToken, telegramChatIds, googleMapsApiKey],
  },
  async () => {
    if (!hasTelegramConfig()) {
      logger.warn('reconcileOrderNotifications: Telegram config missing; skipping reconciliation');
      return;
    }
    const { orders, payments } = await runOrderNotificationReconciliation(getFirestore());
    // Log every run, idle ones included: the scan's cost is otherwise invisible.
    logger.info('Order notification reconciliation completed', orders);
    logger.info('Payment notification reconciliation completed', payments);
  },
);

// Staff-only recovery endpoint: the kitchen alert is normally emitted by
// onOrderWritten, so the only legitimate caller left is a signed-in staff
// member retrying an alert that failed permanently (forceRetry below). The
// old public proof (doc id + guessable display number) let anyone who
// learned both arm a retry, so staff auth is required now. Reads strictly
// from the Firestore order doc and deduplicates atomically.
export const sendOrderNotification = onCall(
  // The default 60s callable timeout is shorter than the worst-case split
  // delivery send (~86s budget); see TELEGRAM_DELIVERY_BUDGET_MS.
  { secrets: [telegramToken, telegramChatIds, googleMapsApiKey], timeoutSeconds: TELEGRAM_SEND_TIMEOUT_SECONDS },
  async (request) => {
    await requireStaffAsync(request, { failClosedOnInconclusive: true });

    const d = request.data || {};
    const orderDocId =
      typeof d.orderDocId === 'string' && ALNUM_DOC_ID.test(d.orderDocId) ? d.orderDocId : null;
    if (!orderDocId) {
      throw new HttpsError('invalid-argument', 'Missing orderDocId');
    }
    const orderNumber = cleanStr(d.orderNumber, 32, 'orderNumber');
    const idempotencyKey = d.idempotencyKey;

    const orderSnap = await getFirestore().collection('orders').doc(orderDocId).get();
    if (!orderSnap.exists) {
      throw new HttpsError('not-found', 'Order not found');
    }
    const orderData = orderSnap.data()!;
    // A reference mismatch is not an auth failure: throwing permission-denied
    // here made the KDS classify it as an expired staff session and halt the
    // whole board over one legacy/migrated doc. failed-precondition keeps it
    // a per-order rejection (callers surface the message, staff can retry).
    if (orderData.orderId !== orderNumber && !matchesIdempotentOrderDocId(orderDocId, idempotencyKey)) {
      throw new HttpsError('failed-precondition', 'Order reference mismatch');
    }
    // Both terminal states are ineligible (D1/B-4 class): the trigger path,
    // the reconciler, and the KDS UI button already exclude Completed;
    // this staff-retry entry point must not announce finished food either.
    if (!isOrderVisibleInKds(orderData) || orderData.status === 'Cancelled' || orderData.status === 'Completed') {
      throw new HttpsError('failed-precondition', 'Order is not eligible for kitchen notification');
    }

    try {
      // Ignore caller-supplied timeStr; derive strictly from the stored order timestamp.
      const result = await notifyOrderOnce(orderDocId, orderData, '', { forceRetry: true });
      if (result.permanentFailure) {
        throw new HttpsError('failed-precondition', 'Telegram notification failed permanently');
      }
      if (result.inFlight) {
        return { success: true, inFlight: true };
      }
      return result.alreadySent ? { success: true, alreadySent: true } : { success: true };
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      throw new HttpsError('internal', 'Failed to send Telegram notification');
    }
  });
