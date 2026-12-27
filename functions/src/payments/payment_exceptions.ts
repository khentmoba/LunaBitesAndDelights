import { getFirestore } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { requireStaffAsync } from '../util/security';
import { PAYMENT_EXCEPTIONS_COLLECTION, resolveException } from './paymongo';
import { FieldValue } from 'firebase-admin/firestore';

// Read lazily: paymongo.ts imports this module's invalidator, and this
// module imports resolveException from paymongo — a module cycle. A top-level
// `const x = PAYMENT_EXCEPTIONS_COLLECTION` would capture `undefined` when
// paymongo is the first module to load, so resolve the name at call time.
export const openStatusBackfillCollection = (): string => PAYMENT_EXCEPTIONS_COLLECTION;
/** Batch size for the one-time missing-status backfill scan. */
export const OPEN_STATUS_BACKFILL_PAGE_SIZE = 500;
/** Hard cap on docs one backfill run will scan (re-run safe: idempotent). */
export const OPEN_STATUS_BACKFILL_MAX_SCAN = 5000;

export const PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT = 100;
/** Fallback scan page size when the composite index is not deployed. */
export const PAYMENT_EXCEPTIONS_FALLBACK_PAGE_SIZE = 200;
/** Hard cap on docs the fallback scan reads per list call. */
export const PAYMENT_EXCEPTIONS_FALLBACK_MAX_SCAN = 1000;
/** Per-page size for the OPEN-backlog count scan. */
export const PAYMENT_EXCEPTIONS_COUNT_PAGE_SIZE = 200;
/**
 * Hard cap on docs the OPEN-backlog count reads per call. Past the cap the
 * count is reported as exactly the cap (a floor, not the true backlog) and
 * the caller logs a warn, so a huge backlog can never make the daily call
 * unbounded or silently zero.
 */
export const PAYMENT_EXCEPTIONS_COUNT_MAX_SCAN = 2000;

/**
 * How long one count's missing-status scan result is memoized per db. The
 * scan pages the whole collection hunting legacy rows without a `status`;
 * after the one-time backfill stamps them all it reads up to the cap to find
 * zero, on every scheduled/manual daily report, forever (D9 retirement is a
 * separate operator-gated follow-up). A short TTL collapses repeat counts on
 * a warm instance; `recordPaymentException`/`resolveException` invalidate
 * immediately because a new missing-status row (writer read-failure path) or
 * a resolve changes what the count must report. Bounded read-amplification
 * only: the count is a report line, never money movement.
 */
export const PAYMENT_EXCEPTIONS_COUNT_CACHE_TTL_MS = 5 * 60 * 1000;

interface MissingStatusCacheEntry {
  missingCount: number;
  missingTruncated: boolean;
  cachedUntil: number;
}
const missingStatusCacheByDb = new WeakMap<object, MissingStatusCacheEntry>();

// P-3: the pre-index fallback count is memoized too (same TTL). The indexed
// path already memoizes its missing-status scan; without this the fallback
// re-paged up to 2,000 docs on every daily report until the index deploys.
interface FallbackCountCacheEntry { count: number; capped: boolean; cachedUntil: number }
const fallbackCountCacheByDb = new WeakMap<object, FallbackCountCacheEntry>();

/** Drops the memoized counts for `db` (writer/resolve invalidation). */
export function invalidateMissingStatusCount(db: object): void {
  missingStatusCacheByDb.delete(db);
  fallbackCountCacheByDb.delete(db);
}

export interface PaymentExceptionDto {
  id: string;
  sessionId: string;
  paymentId: string;
  orderDocId: string;
  referenceNumber: string;
  paidCentavos: number | null;
  expectedCentavos: number | null;
  reason: string;
  source: string;
  status: string;
  lastSeenAt: string;
  expireAt: string;
}

function exceptionTimeMs(data: Record<string, any>): number {
  const raw = data?.lastSeenAt;
  if (raw && typeof raw === 'object' && typeof raw.toDate === 'function') {
    const ms = raw.toDate().getTime();
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

/**
 * Lists `paymentExceptions` for staff review. Defaults to OPEN exceptions
 * (verified money that could not attach to an order) newest-first; pass a
 * different `status` to review RESOLVED entries. Ordering is by `lastSeenAt`
 * (written as ISO by `recordPaymentException`); a bounded in-memory sort
 * keeps this usable before any composite index exists.
 */
export function paymentExceptionListQuery(
  col: { where: Function; orderBy: Function },
  status: string,
  limit: number,
): unknown {
  if (status === 'ALL') return col.orderBy('lastSeenAt', 'desc').limit(limit);
  return col.where('status', '==', status).orderBy('lastSeenAt', 'desc').limit(limit);
}

/** Normalizes a paymentExceptions document into a DTO, never echoing raw Firestore values. */
export function normalizePaymentExceptionDoc(id: string, data: Record<string, any> | undefined): PaymentExceptionDto {
  const d = data ?? {};
  const str = (v: unknown, max = 300): string => (typeof v === 'string' ? v.slice(0, max) : '');
  const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const lastSeenAt = typeof d.lastSeenAt === 'string' ? d.lastSeenAt : '';
  const expireAtRaw = d.expireAt;
  const expireAt = expireAtRaw && typeof expireAtRaw.toDate === 'function'
    ? expireAtRaw.toDate().toISOString()
    : typeof expireAtRaw === 'string' ? expireAtRaw : '';
  return {
    id,
    sessionId: str(d.sessionId, 128),
    paymentId: str(d.paymentId, 128),
    orderDocId: str(d.orderDocId, 128),
    referenceNumber: str(d.referenceNumber, 128),
    paidCentavos: numOrNull(d.paidCentavos),
    expectedCentavos: numOrNull(d.expectedCentavos),
    reason: str(d.reason),
    source: str(d.source, 32),
    status: str(d.status, 32) || 'OPEN',
    lastSeenAt,
    expireAt,
  };
}

/**
 * Staff-only reader for the reconciliation queue written by
 * `recordPaymentException` (in `./paymongo`). Bounded to
 * `PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT` docs and newest-first; falls back to a
 * bounded scan + in-memory sort when the composite index is not deployed
 * yet. Lives in its own secret-free file so a PayMongo secret outage cannot
 * take down the reconciliation reader: it reads no secret.
 */
// 120s: the fallback pages up to 1000 docs on a cold instance; the staff
// clients allow 150s (payments.ts, dashboard.ts), so a slow scan completes
// client-side too.
export const getPaymentExceptions = onCall({ timeoutSeconds: 120 }, async (request) => {
  await requireStaffAsync(request);
  const rawStatus = typeof request.data?.status === 'string' ? request.data.status.trim().toUpperCase() : 'OPEN';
  const status = rawStatus === 'RESOLVED' || rawStatus === 'ALL' ? rawStatus : 'OPEN';
  const rawLimit = request.data?.limit;
  const n = typeof rawLimit === 'number' ? rawLimit : Number(rawLimit);
  const limit = Number.isFinite(n) && n > 0
    ? Math.max(1, Math.trunc(n))
    : PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT;
  // Probe one extra doc so the client can tell "exactly N" from "N more
  // exist": the old page returned at most `limit` with no hasMore signal, so
  // the staff banner claimed truncation at exactly 100. The server still
  // caps the returned page at PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT.
  const fetchLimit = Math.min(PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT + 1, limit + 1);

  const col = getFirestore().collection(PAYMENT_EXCEPTIONS_COLLECTION);
  const matches = (data: Record<string, any>): boolean => {
    if (status === 'ALL') return true;
    const s = typeof data.status === 'string' && data.status.length > 0 ? data.status : 'OPEN';
    return s === status;
  };

  let docs: { id: string; data(): Record<string, any> | undefined }[] = [];
  let fallbackCapped = false;
  try {
    const query = paymentExceptionListQuery(col as never, status, fetchLimit) as { get(): Promise<{ docs: typeof docs }> };
    const snap = await query.get();
    docs = snap.docs as typeof docs;
  } catch (err: any) {
    // No composite index yet: page the newest-first scan until `limit`
    // matches are collected (or the scan cap is hit), so older OPEN
    // exceptions are not starved by a newest-400 window full of RESOLVED
    // rows. The composite index + TTL deploy remains the durable fix
    // (see docs/DEPLOYMENT_STATE.md §8); this keeps the queue usable until then.
    if (err?.code !== 9 && err?.code !== 'failed-precondition' && !String(err?.message ?? '').toLowerCase().includes('requires an index')) {
      throw err;
    }
    logger.warn('paymentExceptions composite index missing; falling back to paged lastSeenAt scan. Run `firebase deploy --only firestore:indexes` to enable indexed status filtering.');
    docs = [];
    let scanned = 0;
    let cursor: { id: string; data(): Record<string, any> | undefined } | null = null;
    let capped = false;
    while (docs.length < fetchLimit && scanned < PAYMENT_EXCEPTIONS_FALLBACK_MAX_SCAN) {
      const pageSize = Math.min(PAYMENT_EXCEPTIONS_FALLBACK_PAGE_SIZE, PAYMENT_EXCEPTIONS_FALLBACK_MAX_SCAN - scanned);
      const base = col.orderBy('lastSeenAt', 'desc') as unknown as {
        limit(n: number): { get(): Promise<{ docs: typeof docs }> };
        startAfter(doc: unknown): {
          limit(n: number): { get(): Promise<{ docs: typeof docs }> };
        };
      };
      const snap: { docs: typeof docs } = cursor ? await base.startAfter(cursor).limit(pageSize).get() : await base.limit(pageSize).get();
      if (snap.docs.length === 0) break;
      scanned += snap.docs.length;
      for (const doc of snap.docs) {
        if (matches(doc.data() ?? {})) {
          docs.push(doc);
          if (docs.length >= fetchLimit) break;
        }
      }
      if (snap.docs.length < pageSize) break;
      cursor = snap.docs[snap.docs.length - 1];
      if (docs.length < fetchLimit && scanned >= PAYMENT_EXCEPTIONS_FALLBACK_MAX_SCAN) capped = true;
    }
    if (capped) {
      fallbackCapped = true;
      logger.warn('getPaymentExceptions fallback scan capped before collecting limit matches', { status, limit, scanned });
    }
  }
  docs.sort((a, b) => exceptionTimeMs(b.data() ?? {}) - exceptionTimeMs(a.data() ?? {}));
  const cappedLimit = Math.min(limit, PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT);
  // A capped pre-index fallback scan cannot prove nothing older exists
  // (older matches may sit past the scan window); unknown counts as more
  // so the truncation banner shows instead of hiding (round 2, D8).
  const hasMore = docs.length > cappedLimit || fallbackCapped;
  return {
    success: true,
    hasMore,
    exceptions: docs.slice(0, cappedLimit).map((doc) => normalizePaymentExceptionDoc(doc.id, doc.data())),
  };
});

/**
 * One-time backfill for the missing-status OPEN marker. Legacy rows written
 * on the writer's read-failure path omit `status`; readers normalize them to
 * OPEN, but the `status == 'OPEN'` count aggregate cannot see them, which
 * forced {@link countOpenPaymentExceptions} to page up to 2,000 docs on
 * every report. This backfill sets `status: 'OPEN'` wherever it is missing
 * (bounded, idempotent — rows already stamped are skipped). Each stamp is a
 * compare-and-swap transaction that re-reads the doc and writes only when
 * the status is still missing, so a staff RESOLVE landing between the scan
 * read and the stamp can never be overwritten back to OPEN (round 2, D6).
 * Run once after deploy via
 * `functions/scripts/backfill-payment-exception-status.js`; the count's
 * missing-status scan stays as the pre-migration fallback until the run
 * reports `missingStatusFound: 0` (retiring that scan is a separate
 * operator-gated follow-up once the run verifies clean, D9).
 */
export async function backfillMissingOpenStatus(
  db: Pick<FirebaseFirestore.Firestore, 'collection'> & {
    runTransaction?: FirebaseFirestore.Firestore['runTransaction'];
  },
  opts: { apply?: boolean; log?: (msg: string) => void } = {},
): Promise<{ scanned: number; missingStatusFound: number; stamped: number; capped: boolean }> {
  const apply = opts.apply ?? false;
  const log = opts.log ?? ((msg: string) => console.log(msg));
  const col = db.collection(openStatusBackfillCollection());
  const hasTx = typeof db.runTransaction === 'function';
  let scanned = 0;
  let missingStatusFound = 0;
  let stamped = 0;
  let capped = false;
  const stampOne = async (doc: { ref: unknown }): Promise<boolean> => {
    if (hasTx) {
      let applied = false;
      await db.runTransaction!(async (tx) => {
        // Reset per attempt (round 3, D10): a contended commit retries this
        // callback, and a stale `applied = true` from attempt 1 would
        // overstate the stamped count when attempt 2 skips on a racing
        // RESOLVE. The outcome is derived from the final callback run.
        applied = false;
        const fresh = (await tx.get(doc.ref as never)) as unknown as {
          exists: boolean;
          data(): Record<string, any> | undefined;
        };
        if (!fresh.exists) return;
        const status = fresh.data()?.status;
        if (typeof status === 'string' && status.length > 0) return;
        tx.update(doc.ref as never, {
          status: 'OPEN',
          statusBackfilledAt: FieldValue.serverTimestamp(),
        });
        applied = true;
      });
      return applied;
    }
    // Minimal fakes without transactions stamp directly; production always
    // takes the CAS path above.
    const ref = doc.ref as { update?: (patch: Record<string, unknown>) => Promise<unknown> };
    if (typeof ref?.update === 'function') {
      await ref.update({ status: 'OPEN', statusBackfilledAt: FieldValue.serverTimestamp() });
      return true;
    }
    return false;
  };
  let cursor: { id: string } | null = null;
  while (scanned < OPEN_STATUS_BACKFILL_MAX_SCAN) {
    const pageSize = Math.min(
      OPEN_STATUS_BACKFILL_PAGE_SIZE,
      OPEN_STATUS_BACKFILL_MAX_SCAN - scanned,
    );
    const base = col.orderBy('lastSeenAt', 'desc') as unknown as {
      limit(m: number): { get(): Promise<{ docs: { id: string; ref: unknown; data(): Record<string, any> | undefined }[] }> };
      startAfter(doc: unknown): {
        limit(m: number): { get(): Promise<{ docs: { id: string; ref: unknown; data(): Record<string, any> | undefined }[] }> };
      };
    };
    const snap: { docs: { id: string; ref: unknown; data(): Record<string, any> | undefined }[] } = cursor
      ? await base.startAfter(cursor).limit(pageSize).get()
      : await base.limit(pageSize).get();
    if (snap.docs.length === 0) break;
    scanned += snap.docs.length;
    for (const doc of snap.docs) {
      const status = doc.data()?.status;
      if (typeof status === 'string' && status.length > 0) continue;
      missingStatusFound += 1;
      if (!apply) continue;
      if (await stampOne(doc)) stamped += 1;
    }
    if (snap.docs.length < pageSize) break;
    cursor = snap.docs[snap.docs.length - 1];
    if (scanned >= OPEN_STATUS_BACKFILL_MAX_SCAN && snap.docs.length === pageSize) {
      const probe = await base.startAfter(cursor).limit(1).get();
      if (probe.docs.length > 0) capped = true;
    }
  }
  const summary = { scanned, missingStatusFound, stamped, capped };
  log(`backfillMissingOpenStatus ${apply ? 'apply' : 'dry-run'} ${JSON.stringify(summary)}`);
  return summary;
}

/**
 * Counts OPEN payment exceptions (verified money that could not attach to an
 * order) for the daily sales report, so a growing reconciliation backlog is
 * surfaced to staff instead of only existing as log lines (R2). OPEN means
 * `status === 'OPEN'` **or** a missing/empty status: the writer omits
 * `status` (rather than writing OPEN) on its read-failure path
 * (`paymongo.ts` `withStatus`), and the list matcher / DTO treat missing as
 * OPEN, so the count uses the same population on both paths — the indexed
 * aggregate counts `status == 'OPEN'` and the fallback adds the
 * missing-status rows, keeping the counted set identical before and after
 * the composite-index deploy (D4).
 *
 * Bounded: reads at most `PAYMENT_EXCEPTIONS_COUNT_MAX_SCAN` docs on the
 * pre-index fallback. Past the cap, `capped` is true and `count` is the
 * OPEN rows found **inside the newest-window scan** — a floor for one
 * window bound but potentially zero when older OPEN rows sit past the
 * window (D3), so callers must surface `capped` even at count 0 and never
 * read it as "queue clean". The indexed path has no window: `capped`
 * reports a backlog at or above the cap for message wording only.
 * Returns `{ count, capped }`; throws on an unexpected Firestore failure so
 * the caller can decide how to degrade (the daily report omits the line).
 */
export async function countOpenPaymentExceptions(
  db: Pick<FirebaseFirestore.Firestore, 'collection'>,
): Promise<{ count: number; capped: boolean }> {
  const col = db.collection(PAYMENT_EXCEPTIONS_COLLECTION);
  const isMissingIndex = (err: any): boolean =>
    err?.code === 9 ||
    err?.code === 'failed-precondition' ||
    String(err?.message ?? '').toLowerCase().includes('requires an index');

  try {
    const agg = await (col as any).where('status', '==', 'OPEN').count().get();
    const n = agg?.data?.()?.count;
    const openCount = typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
    // Missing-status rows (writer read-failure path) count as OPEN; add them
    // so the indexed and fallback populations match (D4). Firestore has no
    // "field absent" predicate, so page the small missing-status set with a
    // bounded scan instead of silently dropping those rows post-index.
    if (typeof (col as any).where !== 'function') {
      return { count: openCount, capped: openCount >= PAYMENT_EXCEPTIONS_COUNT_MAX_SCAN };
    }
    // Memoized scan (see PAYMENT_EXCEPTIONS_COUNT_CACHE_TTL_MS): a warm
    // instance reuses the missing-status population instead of re-paging
    // the collection on every report.
    const cached = missingStatusCacheByDb.get(db);
    if (cached && Date.now() < cached.cachedUntil) {
      return { count: openCount + cached.missingCount, capped: cached.missingTruncated };
    }
    let missingCount = 0;
    let missingCursor: { id: string } | null = null;
    let missingScanned = 0;
    let missingTruncated = false;
    while (missingScanned < PAYMENT_EXCEPTIONS_COUNT_MAX_SCAN) {
      const pageSize = Math.min(
        PAYMENT_EXCEPTIONS_COUNT_PAGE_SIZE,
        PAYMENT_EXCEPTIONS_COUNT_MAX_SCAN - missingScanned,
      );
      const base = col.orderBy('lastSeenAt', 'desc') as unknown as {
        limit(m: number): { get(): Promise<{ docs: { id: string; data(): Record<string, any> | undefined }[] }> };
        startAfter(doc: unknown): {
          limit(m: number): { get(): Promise<{ docs: { id: string; data(): Record<string, any> | undefined }[] }> };
        };
      };
      const snap: { docs: { id: string; data(): Record<string, any> | undefined }[] } = missingCursor
        ? await base.startAfter(missingCursor).limit(pageSize).get()
        : await base.limit(pageSize).get();
      if (snap.docs.length === 0) break;
      missingScanned += snap.docs.length;
      for (const doc of snap.docs) {
        const s = doc.data()?.status;
        if (typeof s !== 'string' || s.length === 0) missingCount += 1;
      }
      if (snap.docs.length < pageSize) break;
      missingCursor = snap.docs[snap.docs.length - 1];
      // Reaching the cap on a full page may be exact end-of-collection or
      // truncation; probe one extra doc so only a real truncation sets
      // `capped` — an exact-cap scan of the whole collection must not read
      // as "incomplete" (D8).
      if (missingScanned >= PAYMENT_EXCEPTIONS_COUNT_MAX_SCAN && snap.docs.length === pageSize) {
        const probe = await base.startAfter(missingCursor).limit(1).get();
        if (probe.docs.length > 0) missingTruncated = true;
      }
    }
    const count = openCount + missingCount;
    // The aggregate is exact and the missing-status scan above completed
    // (probe-verified), so `capped` reflects only a real truncation — a
    // backlog of exactly the cap is exact, not "at least" (D11).
    missingStatusCacheByDb.set(db, {
      missingCount,
      missingTruncated,
      cachedUntil: Date.now() + PAYMENT_EXCEPTIONS_COUNT_CACHE_TTL_MS,
    });
    return {
      count,
      capped: missingTruncated,
    };
  } catch (err) {
    if (!isMissingIndex(err)) throw err;
  }

  // P-3: memoize the pre-index fallback scan (same TTL as the indexed
  // missing-status memo above) so repeat reports on a warm instance do not
  // re-page up to the cap. Invalidation: writer/resolve (see above).
  const cachedFallback = fallbackCountCacheByDb.get(db);
  if (cachedFallback && Date.now() < cachedFallback.cachedUntil) {
    return { count: cachedFallback.count, capped: cachedFallback.capped };
  }

  // No composite index yet: page the newest-first scan until the cap.
  let count = 0;
  let scanned = 0;
  let cursor: { id: string } | null = null;
  let capped = false;
  while (scanned < PAYMENT_EXCEPTIONS_COUNT_MAX_SCAN) {
    const pageSize = Math.min(
      PAYMENT_EXCEPTIONS_COUNT_PAGE_SIZE,
      PAYMENT_EXCEPTIONS_COUNT_MAX_SCAN - scanned,
    );
    const base = col.orderBy('lastSeenAt', 'desc') as unknown as {
      limit(n: number): { get(): Promise<{ docs: { id: string; data(): Record<string, any> | undefined }[] }> };
      startAfter(doc: unknown): {
        limit(n: number): { get(): Promise<{ docs: { id: string; data(): Record<string, any> | undefined }[] }> };
      };
    };
    const snap: { docs: { id: string; data(): Record<string, any> | undefined }[] } = cursor
      ? await base.startAfter(cursor).limit(pageSize).get()
      : await base.limit(pageSize).get();
    if (snap.docs.length === 0) break;
    scanned += snap.docs.length;
    for (const doc of snap.docs) {
      const s = doc.data()?.status;
      if (typeof s !== 'string' || s.length === 0 || s === 'OPEN') count += 1;
    }
    if (snap.docs.length < pageSize) break;
    cursor = snap.docs[snap.docs.length - 1];
    // Reaching the cap on a full page may be exact end-of-collection or
    // truncation; probe one extra doc so only a real truncation sets
    // `capped` (D8).
    if (scanned >= PAYMENT_EXCEPTIONS_COUNT_MAX_SCAN && snap.docs.length === pageSize) {
      const probe = await base.startAfter(cursor).limit(1).get();
      if (probe.docs.length > 0) capped = true;
    }
  }
  if (capped) {
    logger.warn(
      'countOpenPaymentExceptions scan capped; count covers only the newest window and may understate the backlog',
      { count, scanned },
    );
  }
  fallbackCountCacheByDb.set(db, {
    count,
    capped,
    cachedUntil: Date.now() + PAYMENT_EXCEPTIONS_COUNT_CACHE_TTL_MS,
  });
  return { count, capped };
}

/** Marks one OPEN exception RESOLVED (staff only); RESOLVED is terminal for the writer. */
export const resolvePaymentException = onCall({ timeoutSeconds: 120 }, async (request) => {
  const uid = await requireStaffAsync(request, { failClosedOnInconclusive: true });
  const sessionId = typeof request.data?.sessionId === 'string' ? request.data.sessionId.trim().slice(0, 128) : '';
  if (!sessionId) throw new HttpsError('invalid-argument', 'sessionId is required');
  const count = Number(request.data?.count);
  const countN = Number.isFinite(count) && count > 0 && count <= 20 ? Math.trunc(count) : 1;
  const outcome = await resolveException(getFirestore(), sessionId, uid);
  if (outcome.status === 'not-found' || outcome.status === 'missing-session') {
    throw new HttpsError('not-found', 'Payment exception not found');
  }
  return { success: true, status: outcome.status, sessionId, count: countN };
});
