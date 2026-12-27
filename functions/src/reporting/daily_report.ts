import { onSchedule } from 'firebase-functions/v2/scheduler';
import { HttpsError } from 'firebase-functions/v2/https';
import { getFirestore, Timestamp, Firestore } from 'firebase-admin/firestore';
import { aggregateDailySales, salesReportMessage } from './aggregator';
import { countOpenPaymentExceptions } from '../payments/payment_exceptions';
import { sendToAll, escapeMd, isPermanentTelegramError } from '../telegram_api';
import { phtDateLabel } from '../util';
import { telegramToken, telegramChatIds } from '../secrets';
import { persistDocWithBackoff } from '../orders/send_notification';
import * as logger from 'firebase-functions/logger';

const DAILY_REPORTS_SENT_COLLECTION = 'daily_reports_sent';
// The lease must outlive one invocation (120s configured timeout) so a
// concurrent retry cannot double-send. The TTL (180s) is deliberately
// longer than the function timeout: aggregation runs before the claim, so
// the lease only covers the multi-chunk Telegram send, and a slow send
// that approaches the timeout must not be reclaimable mid-flight by the
// scheduler's next retry. (Once the derived-views backfill lands and
// aggregation stops scanning orders, the pre-claim window shrinks further.)
const DAILY_REPORT_CLAIM_TTL_MS = 3 * 60 * 1000;
const DAILY_REPORT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Scheduled retries: a transient Telegram failure marks the guard
 *  `failed` (aggregation runs before the claim and writes nothing on
 *  failure); the next attempt reclaims it. Without retries, that day's
 *  report is never sent. */
export const DAILY_REPORT_RETRY_COUNT = 5;
const SENT_CACHE_MAX_ENTRIES = 30;
const sentDailyReportsByDb = new WeakMap<object, Map<string, { expiresAt: number; deliveredChatIds: string[] }>>();

function isSentInMemory(db: object, dateLabel: string, nowMs: number): boolean {
  const cache = sentDailyReportsByDb.get(db);
  if (!cache) return false;
  const entry = cache.get(dateLabel);
  if (!entry) return false;
  if (entry.expiresAt <= nowMs) {
    cache.delete(dateLabel);
    return false;
  }
  return true;
}

/**
 * Chat IDs this instance delivered for `dateLabel` on its successful send
 * (REL-3). Empty when nothing was recorded in memory; the claim shortcut
 * merges this into the guard write so a failed sent-state persist does not
 * lose the partial-delivery trail.
 */
function getSentInMemoryDeliveredChatIds(db: object, dateLabel: string): string[] {
  const cache = sentDailyReportsByDb.get(db);
  if (!cache) return [];
  const entry = cache.get(dateLabel);
  if (!entry) return [];
  if (entry.expiresAt <= Date.now()) {
    cache.delete(dateLabel);
    return [];
  }
  return entry.deliveredChatIds;
}

function markSentInMemory(db: object, dateLabel: string, nowMs: number, deliveredChatIds: string[] = []): void {
  let cache = sentDailyReportsByDb.get(db);
  if (!cache) {
    cache = new Map<string, { expiresAt: number; deliveredChatIds: string[] }>();
    sentDailyReportsByDb.set(db, cache);
  }
  cache.set(dateLabel, { expiresAt: nowMs + 24 * 60 * 60 * 1000, deliveredChatIds: [...deliveredChatIds] });
  if (cache.size > SENT_CACHE_MAX_ENTRIES) {
    for (const [k, entry] of cache) {
      if (entry.expiresAt <= nowMs || cache.size > SENT_CACHE_MAX_ENTRIES) cache.delete(k);
      if (cache.size <= SENT_CACHE_MAX_ENTRIES) break;
    }
  }
}

/** Resolves the scheduled PHT day, even when a retry runs after midnight. */
export function scheduledReportDate(scheduleTime?: string, eventTime?: string, now = new Date()): string {
  for (const raw of [scheduleTime, eventTime]) {
    if (!raw) continue;
    const parsed = new Date(raw);
    if (Number.isFinite(parsed.getTime())) return phtDateLabel(parsed);
  }
  return phtDateLabel(now);
}

/**
 * PHT day before the scheduled day, used by the 00:05 run so the report
 * aggregates a complete PHT day. A 23:55 run aggregated dailyStats before
 * the day ended, so orders placed in the last 5 minutes appeared in no
 * Telegram daily report (totals stayed correct; only the message dropped).
 */
export function previousPhtDateLabel(dateLabel: string): string {
  const [y, m, d] = (dateLabel || '').split('-').map(Number);
  if (!y || !m || !d) return dateLabel;
  const prev = new Date(Date.UTC(y, m - 1, d) - 24 * 60 * 60 * 1000);
  const mm = String(prev.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(prev.getUTCDate()).padStart(2, '0');
  return `${prev.getUTCFullYear()}-${mm}-${dd}`;
}

export type DailyReportClaimStatus = 'claimed' | 'already-sent' | 'in-flight' | 'failed-permanent';

export function evaluateDailyReportClaim(
  current: Record<string, any> | undefined,
  nowMs = Date.now(),
): DailyReportClaimStatus {
  if (!current) return 'claimed';
  if (current.status === 'sent') return 'already-sent';
  if (current.status === 'failed_permanent') return 'failed-permanent';
  if (current.status === 'sending') {
    const claimedAt = current.claimedAt;
    if (typeof claimedAt === 'number' && Number.isFinite(claimedAt) && nowMs - claimedAt < DAILY_REPORT_CLAIM_TTL_MS) {
      return 'in-flight';
    }
  }
  return 'claimed';
}

export function canClaimDailyReport(
  current: Record<string, any> | undefined,
  nowMs = Date.now(),
): boolean {
  return evaluateDailyReportClaim(current, nowMs) === 'claimed';
}

export async function runDailySalesReport(
  dateLabel = phtDateLabel(),
  opts: {
    db?: Firestore;
    persistBackoffMs?: number[];
    aggregate?: typeof aggregateDailySales;
  } = {},
): Promise<{ sent: boolean; skipped?: boolean; inFlight?: boolean; permanentFailure?: boolean }> {
  const db = opts.db ?? getFirestore();
  const aggregate = opts.aggregate ?? aggregateDailySales;
  const guardRef = db.collection(DAILY_REPORTS_SENT_COLLECTION).doc(dateLabel);

  // Aggregate BEFORE claiming the lease (mirrors manual_report.ts): the lease
  // TTL is 180s, and a slow aggregation inside it let the scheduler's
  // retry reclaim the day and double-send. The claim timestamp is taken
  // after aggregating so claimedAt is fresh, not stale by the aggregation.
  logger.info(`Running daily report for ${dateLabel}`);
  let report: Awaited<ReturnType<typeof aggregateDailySales>>;
  try {
    report = await aggregate(dateLabel);
  } catch (err: any) {
    // Pre-backfill, the fallback scan throws failed-precondition once order
    // history passes the 20-page cap. Retrying re-scans up to 20k docs and
    // throws again — up to 6× the read cost for zero report (retryCount: 5).
    // This failure is deterministic until the derived-views backfill lands,
    // so log loud and return without throwing: no scheduler retry can fix it.
    if (err instanceof HttpsError && err.code === 'failed-precondition') {
      logger.error(
        `Daily report for ${dateLabel} cannot run: order history exceeds the fallback scan limit. ` +
        'Run backfill-derived-views to enable dailyStats (docs/DEPLOYMENT_STATE.md §8). Not retrying.',
        err,
      );
      // R-2: staff must see this without reading logs — a silent no-report
      // day looks like a quiet day. Best-effort single ops warning; a send
      // failure here must never mask the deterministic skip above.
      try {
        await sendToAll(
          `📊 *Daily Sales Report — ${escapeMd(dateLabel)}*\n\n` +
          '_Could not run: order history exceeds the fallback scan limit. ' +
          'Run the derived-views backfill (docs/DEPLOYMENT_STATE.md §8)._',
        );
      } catch (sendErr) {
        logger.warn('Daily-report ops warning failed to send', sendErr);
      }
      return { sent: false, skipped: true };
    }
    throw err;
  }
  // A zero-order day returns null from the aggregator, but an OPEN payment-
  // exception backlog must still surface (R2): verified money needs staff
  // reconciliation even on a quiet day. Best-effort read; failures log and
  // omit. A capped scan surfaces even at count 0 (D3) so a starved window
  // never reads as a clean queue.
  // Non-null reports already carry the aggregator's count (counted once,
  // after the aggregator confirmed a body exists); only the zero-order path
  // counts here, so a quiet day pays exactly one bounded scan (A2).
  let openExceptions = 0;
  let openExceptionsCapped = false;
  if (!report) {
    try {
      const backlog = await countOpenPaymentExceptions(db);
      openExceptions = backlog.count;
      openExceptionsCapped = backlog.capped;
    } catch (err) {
      logger.warn(`Failed to count OPEN payment exceptions for daily report ${dateLabel}; omitting the backlog line`, err);
      openExceptions = 0;
      openExceptionsCapped = false;
    }
  }
  const backlogSuffix = openExceptions > 0
    ? `\n\n⚠️ *${openExceptionsCapped ? 'at least ' : ''}${openExceptions} payment exception(s) OPEN* — verified PayMongo payments that could not attach to an order; review in Staff → Payments.`
    : openExceptionsCapped
      ? `\n\n⚠️ *Payment-exception backlog check incomplete* — the newest-window scan hit its cap before confirming the OPEN count; review Staff → Payments.`
      : '';
  const message = !report
    ? `📊 *Daily Sales Report — ${escapeMd(dateLabel)}*\n\n_No orders recorded today\\._${backlogSuffix}`
    : salesReportMessage(report, {
        title: 'Daily Sales Report',
        footer: '✅ _All records persisted to Firestore_',
      });
  const nowMs = Date.now();
  const expireAt = Timestamp.fromMillis(nowMs + DAILY_REPORT_TTL_MS);

  const { status: claimStatus, deliveredChatIds } = await db.runTransaction<{
    status: DailyReportClaimStatus;
    deliveredChatIds: string[];
  }>(async (tx) => {
    const snap = await tx.get(guardRef);
    const existing = snap.exists ? snap.data() : undefined;
    const prevDelivered = Array.isArray(existing?.deliveredChatIds)
      ? existing.deliveredChatIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const status = evaluateDailyReportClaim(existing, nowMs);
    if (status !== 'claimed') {
      return { status, deliveredChatIds: prevDelivered };
    }
    if (existing?.status === 'sending' && isSentInMemory(db, dateLabel, nowMs)) {
      // REL-3: this instance delivered earlier but its sent-state persist
      // failed (and the fallback delivered-chats write may have too), so
      // the guard's persisted deliveredChatIds can lag the chats that
      // actually received the report. Record `sent` together with the
      // union of persisted + in-memory delivered sets instead of dropping
      // the newly delivered chats from the trail — mirrors
      // manual_report.ts's allDelivered merge. Reads the per-db in-memory
      // set maintained by markSentInMemory alongside the sent marker.
      const inMemoryDelivered = getSentInMemoryDeliveredChatIds(db, dateLabel);
      const mergedDelivered = Array.from(new Set([...prevDelivered, ...inMemoryDelivered]));
      tx.set(
        guardRef,
        { status: 'sent', sentAt: nowMs, lastError: null, deliveredChatIds: mergedDelivered },
        { merge: true },
      );
      return { status: 'already-sent', deliveredChatIds: mergedDelivered };
    }
    tx.set(guardRef, { status: 'sending', claimedAt: nowMs, expireAt }, { merge: true });
    return { status, deliveredChatIds: prevDelivered };
  });

  if (claimStatus === 'in-flight') {
    logger.warn(`Daily report for ${dateLabel} is currently in-flight; caller should retry until settled`);
    return { sent: false, skipped: true, inFlight: true };
  }
  if (claimStatus !== 'claimed') {
    logger.info(`Daily report for ${dateLabel} already sent or permanently failed; skipping duplicate run`);
    return { sent: false, skipped: true, inFlight: false };
  }

  let newlyDelivered: string[];
  try {
    const res = await sendToAll(message, { skipChatIds: deliveredChatIds });
    newlyDelivered = res.deliveredChatIds;
  } catch (err: any) {
    const partialDelivered = Array.isArray(err?.deliveredChatIds)
      ? err.deliveredChatIds.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const mergedDelivered = Array.from(new Set([...deliveredChatIds, ...partialDelivered]));
    const permanent = isPermanentTelegramError(err);
    // Backoff-retry (review D1 class): deliveredChatIds is the only
    // duplicate-send guard for the chats that already got this report.
    const recorded = await persistDocWithBackoff(guardRef, {
      status: permanent ? 'failed_permanent' : 'failed',
      deliveredChatIds: mergedDelivered,
      lastError: String(err?.message || 'unknown').slice(0, 500),
    });
    if (!recorded) {
      logger.warn(`Could not persist daily-report guard status for ${dateLabel}`);
    }
    if (permanent) {
      logger.warn(`Dropping permanent Telegram error for daily report ${dateLabel}`, err);
      return { sent: false, permanentFailure: true };
    }
    throw err;
  }

  const allDelivered = Array.from(new Set([...deliveredChatIds, ...newlyDelivered]));
  markSentInMemory(db, dateLabel, Date.now(), allDelivered);
  const sentPayload = {
    status: 'sent',
    sentAt: Date.now(),
    deliveredChatIds: allDelivered,
    lastError: null,
  };
  const persistBackoffMs = opts.persistBackoffMs ?? [0, 250, 500, 1000];
  let lastPersistErr: unknown = null;
  for (let attempt = 0; attempt < persistBackoffMs.length; attempt++) {
    if (persistBackoffMs[attempt] > 0) {
      await new Promise((resolve) => setTimeout(resolve, persistBackoffMs[attempt]));
    }
    try {
      await guardRef.set(sentPayload, { merge: true });
      lastPersistErr = null;
      break;
    } catch (err) {
      lastPersistErr = err;
    }
  }
  if (lastPersistErr !== null) {
    logger.error(
      `Daily sales report sent for ${dateLabel} but failed to persist sent state after ${persistBackoffMs.length} attempts`,
      { error: lastPersistErr },
    );
    // The guard is still 'sending' with the delivered chats from claim time.
    // Remember who got this report so a retry after the lease expires (on a
    // cold instance, where the in-memory shortcut above cannot help) skips
    // them instead of sending it a second time — mirrors manual_report.ts.
    // Same no-single-shot rule as send_notification.ts: this write is the
    // only duplicate-send guard, so retry it on the persist schedule too.
    let recordedDelivered = false;
    for (let attempt = 0; attempt < persistBackoffMs.length && !recordedDelivered; attempt++) {
      if (persistBackoffMs[attempt] > 0) {
        await new Promise((resolve) => setTimeout(resolve, persistBackoffMs[attempt]));
      }
      try {
        await guardRef.set({ deliveredChatIds: allDelivered, expireAt }, { merge: true });
        recordedDelivered = true;
      } catch {
        // Fall through to the next backoff attempt.
      }
    }
    if (!recordedDelivered) {
      logger.warn(`Could not record delivered chats for daily report ${dateLabel}`);
    }
  }
  return { sent: true };
}

export const dailySalesReport = onSchedule({
  schedule: '5 0 * * *', // 12:05 AM PHT, aggregating the previous complete day
  timeZone: 'Asia/Manila',
  memory: '256MiB',
  timeoutSeconds: 120,
  secrets: [telegramToken, telegramChatIds],
  retryCount: DAILY_REPORT_RETRY_COUNT,
}, async (event) => {
  // The 00:05 run reports the just-completed PHT day. A retry must stay
  // anchored to the scheduled fire time, not drift to the retry's date.
  const dateLabel = previousPhtDateLabel(scheduledReportDate(event.scheduleTime));
  const res = await runDailySalesReport(dateLabel);
  if (res.inFlight) {
    throw new Error(`Daily report for ${dateLabel} is still in-flight; retrying until settled`);
  }
});
