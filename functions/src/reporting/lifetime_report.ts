import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore, FieldPath, Query, QueryDocumentSnapshot, QuerySnapshot } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { phtDateLabel } from '../util';
import { requireStaffAsync } from '../util/security';
import {
  DayStats, FALLBACK_ORDER_FIELDS, applyToDay, contributionOf, dayFromDoc, emptyDay,
  fallbackScanCircuitOpen, isDailyStatsBackfilled, lifetimeReportFromDays, STATS_META_DOC,
  tripFallbackScanCircuit,
} from './daily_stats';

export { STATS_META_DOC };

const FALLBACK_PAGE_SIZE = 1000;
/**
 * Pages one lifetime fallback scan may read inside the 120s callable
 * timeout. At 20,000+ total orders the scan fails loud with the backfill
 * remedy instead of understating totals; running the derived-views backfill
 * (docs/DEPLOYMENT_STATE.md §8) retires this path entirely (A1).
 */
const MAX_FALLBACK_PAGES = 20;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Returns true only for real calendar YYYY-MM-DD dates (rejects e.g. 2026-02-31). */
export function isValidCalendarDate(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

/** Validates and resolves the optional report date range. */
export function resolveReportDateRange(
  params: LifeTimeReportParams,
  todayLabel = phtDateLabel(),
): { start: string; end: string; isAllTime: boolean } {
  if ((params.startDate !== undefined && !isValidCalendarDate(params.startDate)) ||
      (params.endDate !== undefined && !isValidCalendarDate(params.endDate))) {
    throw new HttpsError('invalid-argument', 'Dates must be valid YYYY-MM-DD calendar dates');
  }
  const effectiveStart = params.startDate || '2020-01-01';
  const effectiveEnd = params.endDate || todayLabel;
  if (effectiveStart > effectiveEnd) {
    throw new HttpsError('invalid-argument', 'startDate must be on or before endDate');
  }
  const isAllTime = params.startDate === undefined && params.endDate === undefined;
  return { start: effectiveStart, end: effectiveEnd, isAllTime };
}

interface LifeTimeReportParams {
  startDate?: string; // YYYY-MM-DD (optional, default: earliest order)
  endDate?: string;   // YYYY-MM-DD (optional, default: today)
}

const MAX_DAILY_STATS_DOCS = 3650;

/** Fails loud instead of silently understating totals when a range spans more days than the bounded scan can return. */
export function ensureLifetimeReportNotTruncated(docCount: number): void {
  if (docCount > MAX_DAILY_STATS_DOCS) {
    throw new HttpsError(
      'failed-precondition',
      `Report range exceeds ${MAX_DAILY_STATS_DOCS} days. Narrow the date range and try again.`,
    );
  }
}

// 120s: the client deadline is 150s, so a slow-but-finite scan completes client-side too.
export const getLifetimeSalesReport = onCall({ timeoutSeconds: 120 }, async (request) => {
  await requireStaffAsync(request);
  const db = getFirestore();
  try {
    const params = (request.data || {}) as LifeTimeReportParams;
    const dateRange = resolveReportDateRange(params, phtDateLabel());
    const { start: effectiveStart, end: effectiveEnd, isAllTime } = dateRange;

    const backfilled = await isDailyStatsBackfilled(db);
    let days: Iterable<DayStats>;
    if (backfilled) {
      // One small doc per trading day instead of every order, bounded to 10 years of daily docs.
      const statsRef = db.collection('dailyStats');
      const statsQuery = isAllTime
        ? statsRef.orderBy('date', 'desc').limit(MAX_DAILY_STATS_DOCS + 1)
        : statsRef.where('date', '>=', effectiveStart).where('date', '<=', effectiveEnd).limit(MAX_DAILY_STATS_DOCS + 1);
      const statsSnap = await statsQuery.get();
      ensureLifetimeReportNotTruncated(statsSnap.size);
      days = statsSnap.docs.map((d) => dayFromDoc(d.id, d.data()));
      logger.info(`Lifetime report ${effectiveStart}..${effectiveEnd} from ${statsSnap.size} dailyStats docs`);
    } else {
      // Not backfilled yet: paginate orders in bounded batches to avoid
      // loading the whole collection at once, in document-ID order for both
      // ranged and all-time reports. Neither a `dateLabel` range nor a
      // `timestamp` range can serve the ranged fallback: dateLabel-excluded
      // legacy docs (no dateLabel, day derived by contributionOf from an
      // ISO-string/numeric `timestamp`) never match a dateLabel query, and
      // a Timestamp-bounded range never matches string/numeric timestamps
      // (Firestore orders values by type; the Timestamp bounds only match
      // Timestamp-typed values). The bounded doc-ID scan (MAX_FALLBACK_PAGES
      // pages under the 120s callable timeout) + in-memory derived-date
      // filter covers every stored shape; the dailyStats backfill (a
      // distinct, prod-gated deploy) retires this fallback entirely.
      if (fallbackScanCircuitOpen(db)) {
        throw new HttpsError(
          'failed-precondition',
          'Order history exceeds fallback scan limit. Run backfill-derived-views to enable dailyStats.',
        );
      }
      const ordersRef = db.collection('orders');
      // Project only the fields contributionOf reads (see daily_stats.ts
      // FALLBACK_ORDER_FIELDS): the pre-backfill scan must not pull full
      // order docs (notes, addresses, ...) into memory.
      const baseQuery = ordersRef.orderBy(FieldPath.documentId()).select(...FALLBACK_ORDER_FIELDS);
      const dayMap = new Map<string, DayStats>();
      let lastDoc: QueryDocumentSnapshot | null = null;
      let totalScanned = 0;
      let pages = 0;
      for (;;) {
        if (pages >= MAX_FALLBACK_PAGES) {
          tripFallbackScanCircuit(db);
          throw new HttpsError(
            'failed-precondition',
            'Order history exceeds fallback scan limit. Run backfill-derived-views to enable dailyStats.',
          );
        }
        pages += 1;
        const pageQuery: Query = lastDoc
          ? baseQuery.startAfter(lastDoc).limit(FALLBACK_PAGE_SIZE)
          : baseQuery.limit(FALLBACK_PAGE_SIZE);
        const snap: QuerySnapshot = await pageQuery.get();
        if (snap.empty) break;
        totalScanned += snap.size;
        for (const doc of snap.docs) {
          const c = contributionOf(doc.data());
          if (!c) continue;
          if (!isAllTime && (c.date < effectiveStart || c.date > effectiveEnd)) continue;
          let day = dayMap.get(c.date);
          if (!day) dayMap.set(c.date, (day = emptyDay(c.date)));
          applyToDay(day, c, 1);
        }
        if (snap.size < FALLBACK_PAGE_SIZE) break;
        lastDoc = snap.docs[snap.docs.length - 1];
      }
      days = dayMap.values();
      logger.info(`Lifetime report ${effectiveStart}..${effectiveEnd} from ${totalScanned} orders (dailyStats not backfilled)`);
    }

    return lifetimeReportFromDays(days, dateRange);
  } catch (error: any) {
    if (error instanceof HttpsError) throw error;
    logger.error('Error getting lifetime sales report:', error);
    throw new HttpsError('internal', 'Failed to retrieve lifetime sales report');
  }
});
