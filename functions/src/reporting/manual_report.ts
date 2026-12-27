import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { Firestore, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { aggregateDailySales, salesReportMessage } from './aggregator';
import { sendToAll } from '../telegram_api';
import { telegramToken, telegramChatIds } from '../secrets';
import { phtDateLabel } from '../util';
import { requireStaffAsync, enforceFixedWindowRateLimit } from '../util/security';
import { isValidCalendarDate } from './lifetime_report';
import { persistDocWithBackoff } from '../orders/send_notification';
import * as logger from 'firebase-functions/logger';

const MANUAL_REPORT_WINDOW_MS = 5 * 60 * 1000;
const MANUAL_REPORT_MAX = 2;
const MANUAL_REPORT_GUARD_COLLECTION = 'daily_reports_sent';
// Matches DAILY_REPORT_CLAIM_TTL_MS (180s > the 120s function timeout):
// aggregation runs before the claim, so the lease only covers the
// multi-chunk Telegram send, and a shorter lease would let a concurrent
// trigger reclaim and double-send while a slow send is still in flight.
const MANUAL_REPORT_CLAIM_TTL_MS = 180 * 1000;
const MANUAL_REPORT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Guard doc for one day's manual report; kept apart from the scheduled report's date doc. */
export const manualReportGuardId = (dateLabel: string): string => `manual-${dateLabel}`;

export interface ManualReportOutcome {
  sent: boolean;
  inFlight?: boolean;
  message: string;
  /** Chats already carrying this day's report, skipped so a retry cannot spam them. */
  skippedChats: number;
}

export type ManualReportClaimStatus = 'claimed' | 'in-flight';

/** Returns 'in-flight' when another manual report send holds an unexpired lease. */
export function evaluateManualReportClaim(
  current: Record<string, any> | undefined,
  nowMs = Date.now(),
): ManualReportClaimStatus {
  if (current?.status === 'sending') {
    const claimedAt = current.claimedAt;
    if (typeof claimedAt === 'number' && Number.isFinite(claimedAt) && nowMs - claimedAt < MANUAL_REPORT_CLAIM_TTL_MS) {
      return 'in-flight';
    }
  }
  return 'claimed';
}

function deliveredIds(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
}

/**
 * Sends one day's sales summary to every Telegram chat. Claims an atomic lease so
 * concurrent triggers cannot double-send, and persists partial deliveries so
 * retrying after a transient failure only reaches the chats that missed it.
 *
 * `dateLabel` defaults to today, but staff may resend a missed day (P2-5):
 * a daily report that exhausts its scheduled retries is otherwise
 * unrecoverable, while its data sits intact in `dailyStats`.
 */
export async function runManualSalesReport(
  dateLabel = phtDateLabel(),
  opts: {
    db?: Firestore;
    aggregate?: typeof aggregateDailySales;
    persistBackoffMs?: number[];
  } = {},
): Promise<ManualReportOutcome> {
  const db = opts.db ?? getFirestore();
  const aggregate = opts.aggregate ?? aggregateDailySales;

  const report = await aggregate(dateLabel);
  if (!report) return { sent: false, message: 'No orders found for today', skippedChats: 0 };

  const guardRef = db.collection(MANUAL_REPORT_GUARD_COLLECTION).doc(manualReportGuardId(dateLabel));
  const nowMs = Date.now();
  const expireAt = Timestamp.fromMillis(nowMs + MANUAL_REPORT_TTL_MS);

  const { status: claimStatus, alreadyDelivered } = await db.runTransaction<{
    status: ManualReportClaimStatus;
    alreadyDelivered: string[];
  }>(async (tx) => {
    const snap = await tx.get(guardRef);
    const guardData = snap.exists ? snap.data() : undefined;
    const status = evaluateManualReportClaim(guardData, nowMs);
    if (status === 'in-flight') {
      return { status, alreadyDelivered: [] };
    }
    // Only a *failed* or expired-in-flight attempt's partial deliveries are
    // skipped. A deliberate second report after status 'sent' reaches every chat.
    const carryForward = guardData?.status === 'failed' || guardData?.status === 'sending'
      ? deliveredIds(guardData.deliveredChatIds)
      : [];
    tx.set(
      guardRef,
      { status: 'sending', claimedAt: nowMs, deliveredChatIds: carryForward, expireAt },
      { merge: true },
    );
    return { status, alreadyDelivered: carryForward };
  });

  if (claimStatus === 'in-flight') {
    logger.warn(`Manual report for ${dateLabel} is already in-flight; skipping duplicate send`);
    return {
      sent: false,
      inFlight: true,
      message: 'Manual sales report is already being sent.',
      skippedChats: 0,
    };
  }

  const message = salesReportMessage(report, {
    title: 'Manual Sales Report',
    subtitle: '_\\(Triggered by Staff\\)_',
  });

  let newlyDelivered: string[];
  try {
    const result = await sendToAll(message, { skipChatIds: alreadyDelivered });
    newlyDelivered = deliveredIds(result?.deliveredChatIds);
  } catch (err: any) {
    // Backoff-retry (review D1 class): deliveredChatIds is the only
    // duplicate-send guard for the chats that already got this report.
    const recorded = await persistDocWithBackoff(guardRef, {
      status: 'failed',
      deliveredChatIds: Array.from(new Set([...alreadyDelivered, ...deliveredIds(err?.deliveredChatIds)])),
      expireAt,
    });
    if (!recorded) {
      logger.warn(`Could not record partial manual report delivery for ${dateLabel}`);
    }
    throw err;
  }

  // Keep the delivered chats on the guard even on success. Deliberate later
  // reports still reach everyone (status 'sent' clears carry-forward), but if
  // every sent-state write fails the stale 'sending' lease must not re-send to
  // chats that already got this report once it expires.
  const allDelivered = Array.from(new Set([...alreadyDelivered, ...newlyDelivered]));
  const sentPayload = { status: 'sent', deliveredChatIds: allDelivered, sentAt: Date.now(), expireAt };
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
      `Manual report for ${dateLabel} sent but its guard doc could not be updated after ${persistBackoffMs.length} attempts`,
      { error: lastPersistErr },
    );
    // The guard is still 'sending'. Remember who got this report so a retry
    // after the lease expires skips them instead of sending it a second time.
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
      logger.warn(`Could not record delivered chats for manual report ${dateLabel}`);
    }
  }
  return { sent: true, message: 'SUCCESS', skippedChats: alreadyDelivered.length };
}

/** Resolves the staff-requested resend date (P2-5): a real-calendar
 *  YYYY-MM-DD passes through (2026-02-31 is rejected — same validation as
 *  resolveReportDateRange, 2026-12-12), anything else (missing, malformed,
 *  non-string) falls back to today's PHT label. Pure so the callable
 *  plumbing stays testable. */
export function resolveManualReportDateLabel(requested: unknown, today = phtDateLabel()): string {
  const trimmed = typeof requested === 'string' ? requested.trim() : '';
  return trimmed && isValidCalendarDate(trimmed) ? trimmed : today;
}

export const triggerManualReport = onCall(
  // 120s: aggregation + a multi-chunk Telegram send can outlast the 60s
  // default (see the claim-TTL note above); the staff client deadline is
  // 150s so the client always outlives the server by an RTT margin.
  { secrets: [telegramToken, telegramChatIds], timeoutSeconds: 120 },
  async (request) => {
    const uid = await requireStaffAsync(request, { failClosedOnInconclusive: true });
    await enforceFixedWindowRateLimit(
      `report:manual:${uid}`,
      MANUAL_REPORT_MAX,
      MANUAL_REPORT_WINDOW_MS,
      'Manual report was just sent. Please wait a few minutes before sending again.',
    );
    // Optional resend of a missed day (P2-5): staff-only and rate-limited as
    // above; the atomic claim/dedupe in runManualSalesReport is unchanged.
    const dateLabel = resolveManualReportDateLabel(request.data?.dateLabel);
    logger.info(`Manual report triggered for ${dateLabel}`);
    try {
      const result = await runManualSalesReport(dateLabel);
      if (!result.sent) {
        return {
          success: false,
          ...(result.inFlight ? { inFlight: true } : {}),
          message: result.message,
        };
      }
      return { success: true, message: result.message };
    } catch (error: any) {
      if (error instanceof HttpsError) throw error;
      logger.error('Error in triggerManualReport', error);
      throw new HttpsError('internal', 'Failed to send manual sales report');
    }
  });
