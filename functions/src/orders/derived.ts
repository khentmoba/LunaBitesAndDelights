import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import {
  isOrderVisibleInKds,
  kdsMirrorDoc,
} from './kds';
import { notifyOrderOnce, notifyPaymentConfirmedOnce, TELEGRAM_SEND_TIMEOUT_SECONDS } from './send_notification';
import { isPermanentTelegramError, hasTelegramConfig } from '../telegram_api';
import { dayDeltas, incrementPayload } from '../reporting/daily_stats';
import { telegramToken, telegramChatIds, googleMapsApiKey } from '../secrets';

export { kdsMirrorDoc };
export const KDS_COLLECTION = 'kds_orders';
export const DAILY_STATS_COLLECTION = 'dailyStats';
const EVENT_GUARD_COLLECTION = 'stats_events';
// Eventarc redelivers for up to ~7 days; the guard must outlive that window so
// a redelivery after the ack-loss boundary cannot double-count the order in
// dailyStats. 14 days leaves margin over the retry window.
export const GUARD_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const KDS_MIRROR_TTL_MS = 10 * 24 * 60 * 60 * 1000;

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const arrB = b as unknown[];
    return a.length === arrB.length && a.every((v, i) => deepEqual(v, arrB[i]));
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.prototype.hasOwnProperty.call(objB, k) && deepEqual(objA[k], objB[k]));
}

export function kdsMirrorWatermarkMs(existing: FirebaseFirestore.DocumentData | undefined): number {
  if (!existing) return 0;
  const serverMs = typeof existing.sourceEventAt?.toMillis === 'function'
    ? existing.sourceEventAt.toMillis()
    : NaN;
  if (Number.isFinite(serverMs)) return serverMs;
  const numericMs = Number(existing.sourceEventMs);
  return Number.isFinite(numericMs) ? numericMs : 0;
}

/** True when the stored mirror is NEWER than the incoming event (its
 *  watermark exceeds the event time): the incoming write is stale and
 *  must be skipped. An absent/older mirror is never newer, so a first
 *  write or a fresh event always proceeds. */
export function isMirrorNewerThanEvent(
  existing: FirebaseFirestore.DocumentData | undefined,
  eventTimeMs: number,
): boolean {
  return kdsMirrorWatermarkMs(existing) > eventTimeMs;
}

/**
 * Returns true when an existing `kds_orders/{id}` mirror doc already matches
 * `next` (ignoring event watermark and TTL metadata, and key insertion order).
 */
export function isKdsMirrorUnchanged(
  existing: FirebaseFirestore.DocumentData | undefined,
  next: ReturnType<typeof kdsMirrorDoc>,
): boolean {
  if (!existing || !existing.expireAt) return false;
  const { sourceEventMs: _s, sourceEventAt: _sa, expireAt: _e, ts: existingTs, ...existingRest } = existing;
  const { ts: nextTs, ...nextRest } = next;
  const existingMs = typeof existingTs?.toMillis === 'function' ? existingTs.toMillis() : NaN;
  const nextMs = typeof nextTs?.toMillis === 'function' ? nextTs.toMillis() : NaN;
  if (!Number.isFinite(existingMs) || existingMs !== nextMs) return false;
  return deepEqual(existingRest, nextRest);
}

/**
 * Returns false when both `before` and `after` are already KDS-visible and
 * produce the exact same mirror projection, skipping a redundant transaction
 * on non-KDS field writes (e.g. `checkoutSessionId`, `checkoutUrl`, `paidAfterCancel`).
 */
export function shouldSyncKdsMirror(
  orderId: string,
  before: FirebaseFirestore.DocumentData | undefined,
  after: FirebaseFirestore.DocumentData | undefined,
): boolean {
  if (!after || !isOrderVisibleInKds(after)) return false;
  if (!before || !isOrderVisibleInKds(before)) return true;
  const prevMirror = kdsMirrorDoc(orderId, before);
  const nextMirror = kdsMirrorDoc(orderId, after);
  const { ts: prevTs, ...prevRest } = prevMirror;
  const { ts: nextTs, ...nextRest } = nextMirror;
  if (prevTs.toMillis() !== nextTs.toMillis()) return true;
  return !deepEqual(prevRest, nextRest);
}

/**
 * Returns true when an order stopped being visible to KDS and its mirror doc
 * must be deleted. Returns false when neither `before` nor `after` was visible
 * (e.g. unpaid GCash lifecycle writes), avoiding an unnecessary transaction.
 */
export function shouldDeleteKdsMirror(
  before: FirebaseFirestore.DocumentData | undefined,
  after: FirebaseFirestore.DocumentData | undefined,
): boolean {
  return Boolean(before && isOrderVisibleInKds(before) && !(after && isOrderVisibleInKds(after)));
}

/**
 * Returns true when an order first becomes visible to the kitchen (immediately
 * on create for Cash/Staff orders, or upon payment confirmation for GCash).
 */
export function shouldNotifyKitchen(
  before: FirebaseFirestore.DocumentData | undefined,
  after: FirebaseFirestore.DocumentData | undefined,
): boolean {
  return Boolean(
    after &&
    // Never announce finished food: a GCash order staff-completed while
    // AWAITING_PAYMENT becomes visible again when payment settles, and
    // isOrderVisibleInKds alone would fire a "please prepare" alert for an
    // order that is already done (BUG-4). Mirrors the reconciler's
    // terminal-status exclusions.
    after.status !== 'Cancelled' &&
    after.status !== 'Completed' &&
    isOrderVisibleInKds(after) &&
    (!before || !isOrderVisibleInKds(before)),
  );
}

/**
 * Returns true when an online GCash order transitions to `paymentStatus: 'PAID'`
 * (including late payments on already-cancelled orders so refund alerts retry durably).
 */
export function shouldNotifyPaymentConfirmed(
  before: FirebaseFirestore.DocumentData | undefined,
  after: FirebaseFirestore.DocumentData | undefined,
): boolean {
  return Boolean(
    after &&
    after.entryType !== 'Staff' &&
    String(after.paymentMethod || '').toLowerCase() === 'gcash' &&
    after.paymentStatus === 'PAID' &&
    before?.paymentStatus !== 'PAID',
  );
}
/**
 * Resolves the order data used for a Telegram alert. A fresh event uses the
 * event snapshot; a >10m-stale retry (Eventarc redelivery) re-reads the order
 * and skips when it is missing or has reached a terminal status, so a late
 * retry never announces "please prepare" for food that already completed or
 * was cancelled — mirroring the reconciler's L1 re-read. A fresh read failure
 * falls back to the event snapshot (notification claims still dedupe, and the
 * reconciler remains the backstop).
 */
export async function resolveTelegramAlertOrder(
  db: FirebaseFirestore.Firestore,
  orderId: string,
  after: FirebaseFirestore.DocumentData,
  eventTimeMs: number,
  nowMs = Date.now(),
): Promise<FirebaseFirestore.DocumentData | null> {
  if (nowMs - eventTimeMs <= 10 * 60 * 1000) return after;
  try {
    const snap = await db.collection('orders').doc(orderId).get();
    if (!snap.exists) {
      logger.info(`Skipping stale Telegram alert for ${orderId}: order doc no longer exists`);
      return null;
    }
    const fresh = snap.data()!;
    if (fresh.status === 'Completed' || fresh.status === 'Cancelled') {
      logger.info(`Skipping stale Telegram alert for ${orderId}: order is already ${fresh.status}`);
      return null;
    }
    return fresh;
  } catch (err) {
    logger.warn(`Could not re-read order ${orderId} before stale Telegram alert; using event snapshot`, err);
    return after;
  }
}

/**
 * Keeps derived views and notifications in step with `orders/{id}`:
 *  - `kds_orders/{id}`: staff-readable projection for real-time KDS.
 *  - `dailyStats/{date}`: per-day sales totals for reports.
 *  - Telegram new-order notification (on create, atomically deduplicated).
 * Retries on transient errors (`retry: true`).
 */
export const onOrderWritten = onDocumentWritten(
  {
    document: 'orders/{orderId}',
    retry: true,
    // Must exceed the worst-case split delivery send (TELEGRAM_DELIVERY_BUDGET_MS
    // ≈ 86s) or the platform kills a send mid-flight and the reconciler
    // re-delivers an alert Telegram already received. Still below the 180s claim TTL.
    timeoutSeconds: TELEGRAM_SEND_TIMEOUT_SECONDS,
    secrets: [telegramToken, telegramChatIds, googleMapsApiKey],
  },
  async (event) => {
    const db = getFirestore();
    const orderId = event.params.orderId;
    const before = event.data?.before?.exists ? event.data.before.data() : undefined;
    const after = event.data?.after?.exists ? event.data.after.data() : undefined;

    const mirrorRef = db.collection(KDS_COLLECTION).doc(orderId);
    const eventTimeMs = (() => {
      const parsed = event.time ? Date.parse(event.time) : NaN;
      return Number.isFinite(parsed) ? parsed : Date.now();
    })();
    const mirror = (async () => {
      const shouldExist = Boolean(after && isOrderVisibleInKds(after));
      if (shouldExist) {
        if (!shouldSyncKdsMirror(orderId, before, after)) return;
        const next = kdsMirrorDoc(orderId, after!);
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(mirrorRef);
          const existing = snap.exists ? snap.data() : undefined;
          // Stale guard first: a newer mirror than this event skips the
          // write; only then may the unchanged-projection check return.
          if (isMirrorNewerThanEvent(existing, eventTimeMs)) return;
          if (isKdsMirrorUnchanged(existing, next)) return;
          tx.set(mirrorRef, {
            ...next,
            sourceEventMs: eventTimeMs,
            sourceEventAt: Timestamp.fromMillis(eventTimeMs),
            expireAt: Timestamp.fromMillis(eventTimeMs + KDS_MIRROR_TTL_MS),
          });
        });
        return;
      }
      if (!shouldDeleteKdsMirror(before, after)) return;
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(mirrorRef);
        if (!snap.exists) return;
        const prevMs = kdsMirrorWatermarkMs(snap.data());
        if (prevMs > eventTimeMs) return;
        tx.delete(mirrorRef);
      });
    })();

    const deltas = dayDeltas(before, after);
    const stats = deltas.size === 0 ? Promise.resolve() : db.runTransaction(async (tx) => {
      const guard = db.collection(EVENT_GUARD_COLLECTION).doc(event.id);
      if ((await tx.get(guard)).exists) return;
      tx.create(guard, {
        orderId,
        at: FieldValue.serverTimestamp(),
        expireAt: Timestamp.fromMillis(eventTimeMs + GUARD_TTL_MS),
      });
      for (const [date, delta] of deltas) {
        tx.set(db.collection(DAILY_STATS_COLLECTION).doc(date), incrementPayload(delta), { merge: true });
      }
    });

    // No age-based skip: the atomic claim in deliverNotificationOnce dedupes,
    // and the reconciler only scans a 6h lookback — deferring a >10m-old event
    // there could push a >6h-delayed event past the window and lose the alert.
    // Stale retries still re-read the order (resolveTelegramAlertOrder) so a
    // now-terminal order is never announced.
    const notify = shouldNotifyKitchen(before, after)
      ? (!hasTelegramConfig()
          ? Promise.resolve().then(() => {
              logger.warn(`Skipping Telegram notification for ${orderId}: TELEGRAM_TOKEN or TELEGRAM_CHAT_ID not configured`);
            })
          : resolveTelegramAlertOrder(db, orderId, after!, eventTimeMs).then((fresh) =>
              fresh ? notifyOrderOnce(orderId, fresh as Record<string, any>) : { sent: false, alreadySent: false, inFlight: false }).then((res) => {
                if (res.inFlight) {
                  throw new Error(`Telegram notification for ${orderId} is still in-flight; retrying until settled`);
                }
                if ((res as { permanentFailure?: boolean }).permanentFailure) {
                  logger.error(`Permanent Telegram order alert failure for ${orderId}; sentinel dropped_log_only (KDS retry surface remains)`);
                }
              }).catch((err) => {
                if (isPermanentTelegramError(err)) {
                  logger.error(`Permanent Telegram order alert failure for ${orderId}; sentinel dropped_log_only (KDS retry surface remains)`, err);
                  return;
                }
                throw err;
              }))
      : Promise.resolve();

    const notifyPayment = (shouldNotifyPaymentConfirmed(before, after) && hasTelegramConfig())
      ? notifyPaymentConfirmedOnce(orderId, after!).then((res) => {
              if (res.inFlight) {
                throw new Error(`Telegram payment notification for ${orderId} is still in-flight; retrying until settled`);
              }
            }).catch((err) => {
              if (isPermanentTelegramError(err)) {
                logger.error(`Permanent Telegram payment alert failure for ${orderId}; sentinel dropped_log_only (reconciler/sentinel remains)`, err);
                return;
              }
              throw err;
            })
      : Promise.resolve();

    const results = await Promise.allSettled([mirror, stats, notify, notifyPayment]);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed.length) {
      for (const f of failed) logger.error(`Derived order views failed for ${orderId}`, f.reason);
      throw failed[0].reason;
    }
  },
);
