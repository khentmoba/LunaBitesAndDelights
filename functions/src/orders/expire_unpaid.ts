import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore, Firestore, FieldValue, FieldPath } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { toIsoTimestamp } from './kds';
import { isMissingIndexError } from '../util';

export const STALE_UNPAID_AGE_MS = 24 * 60 * 60 * 1000;
const BATCH_LIMIT = 200;
const MAX_PAGES = 10;
const EXPIRE_CONCURRENCY = 10;
/**
 * Rotating start cursor for the sweep (M2 interim): missing-index fallback
 * only.
 *
 * Oldest-first path (primary): `.where('paymentStatus', 'in', [...])` +
 * `orderBy('timestamp')`, served by the `(orders: paymentStatus ASC,
 * timestamp ASC)` composite declared in firestore.indexes.json — LIVE in
 * production (verified 2026-12-11 via check:indexes-drift). The sweep drains
 * the oldest backlog first and needs no cursor at all.
 *
 * Fallback path: if the composite is missing (FAILED_PRECONDITION), the
 * sweep degrades to the single-field doc-ID-ordered query below and pages
 * with the rotating doc-ID cursor persisted in `system_state` (SWEEP_CURSOR_DOC)
 * so a >MAX_PAGES backlog's tail is still covered across successive daily
 * runs instead of starving forever. The cursor doc is deleted on any
 * oldest-first run so the fallback resumes from the first document.
 */
export const SWEEP_CURSOR_COLLECTION = 'system_state';
export const SWEEP_CURSOR_DOC = 'stale_unpaid_sweep_cursor';

const EXPIRABLE_PAYMENT_STATUSES = ['AWAITING_PAYMENT', 'PAYMENT_FAILED'] as const;

/**
 * Returns true when an order is still awaiting or failed GCash payment and its
 * timestamp is at least `STALE_UNPAID_AGE_MS` (24h) old.
 *
 * Terminal orders (`Completed`/`Cancelled`) are never stale: a Completed
 * order keeps its outcome, and flipping its paymentStatus to PAYMENT_EXPIRED
 * would paint a `Completed + PAYMENT_EXPIRED` combo that no report expects.
 */
export function isStaleUnpaidOrder(
  data: Record<string, any> | undefined,
  nowMs = Date.now(),
): boolean {
  if (!data || !EXPIRABLE_PAYMENT_STATUSES.includes(data.paymentStatus)) return false;
  if (data.status === 'Completed' || data.status === 'Cancelled') return false;
  const iso = toIsoTimestamp(data.timestamp);
  const tsMs = Date.parse(iso);
  // A fresh PayMongo session re-opens the payment window: the customer can still
  // be mid-GCash on an order older than 24h, so measure from the later of the
  // order timestamp and the last session minted for it.
  const checkoutMs = typeof data.checkoutCreatedAt === 'number' && Number.isFinite(data.checkoutCreatedAt)
    ? data.checkoutCreatedAt
    : 0;
  // Only bail when both timestamps are unusable: a legacy/hand-written doc
  // with a missing timestamp (toIsoTimestamp falls back to the epoch) must
  // still expire once its checkout session is older than the window.
  if ((!Number.isFinite(tsMs) || tsMs <= 0) && checkoutMs <= 0) return false;
  const lastActivityMs = Math.max(Number.isFinite(tsMs) && tsMs > 0 ? tsMs : 0, checkoutMs);
  return nowMs - lastActivityMs >= STALE_UNPAID_AGE_MS;
}

/** Builds the expiration patch without clobbering existing terminal statuses or cancellation reasons. */
export function expireUnpaidUpdate(data: Record<string, any>): Record<string, any> {
  const update: Record<string, any> = {
    paymentStatus: 'PAYMENT_EXPIRED',
    statusUpdatedAt: FieldValue.serverTimestamp(),
  };
  if (data.status !== 'Cancelled' && data.status !== 'Completed') {
    update.status = 'Cancelled';
    update.cancellationReason = 'Payment session expired';
  }
  return update;
}

type QueryLike = ReturnType<Firestore['collection']> extends never
  ? never
  : FirebaseFirestore.Query;

async function fetchSweepPages(params: {
  db: Firestore;
  batchLimit: number;
  maxPages: number;
  cursorId: string | null;
  oldestFirst: boolean;
}): Promise<{
  pages: FirebaseFirestore.QueryDocumentSnapshot[][];
  stoppedOnMaxPages: boolean;
}> {
  const { db, batchLimit, maxPages, cursorId, oldestFirst } = params;
  const pages: FirebaseFirestore.QueryDocumentSnapshot[][] = [];
  let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  let stoppedOnMaxPages = false;

  for (let page = 0; page < maxPages; page++) {
    let q: QueryLike = db
      .collection('orders')
      .where('paymentStatus', 'in', [...EXPIRABLE_PAYMENT_STATUSES]) as unknown as QueryLike;
    if (oldestFirst) {
      // Firestore orderBy excludes docs missing the field, so a
      // timestamp-less legacy doc is only reached by the doc-ID fallback
      // (index missing). Every write path sets `timestamp`
      // (place_order.ts), and such docs are malformed-only; accepted.
      q = (q as FirebaseFirestore.Query).orderBy('timestamp') as unknown as QueryLike;
    }
    q = (q as FirebaseFirestore.Query).limit(batchLimit) as unknown as QueryLike;
    if (lastDoc) {
      q = (q as FirebaseFirestore.Query).startAfter(lastDoc) as unknown as QueryLike;
    } else if (!oldestFirst && cursorId) {
      // Fallback only: a bare string cursor is a field-value boundary, which
      // needs an explicit order matching it; without `orderBy('__name__')`
      // the implicit-order builder has no field order to bind the value to.
      q = (q as FirebaseFirestore.Query).orderBy(FieldPath.documentId()).startAfter(cursorId) as unknown as QueryLike;
    }
    const snap = await (q as FirebaseFirestore.Query).get();
    pages.push(snap.docs);
    if (snap.empty || snap.docs.length < batchLimit) break;
    lastDoc = snap.docs[snap.docs.length - 1];
    if (page === maxPages - 1) stoppedOnMaxPages = true;
  }
  return { pages, stoppedOnMaxPages };
}

async function expireDocs(
  db: Firestore,
  docs: FirebaseFirestore.QueryDocumentSnapshot[],
  nowMs: number,
  concurrency: number,
): Promise<{ expired: number; failed: number }> {
  let expired = 0;
  let failed = 0;
  const staleDocs = docs.filter((doc) => isStaleUnpaidOrder(doc.data(), nowMs));
  for (let i = 0; i < staleDocs.length; i += concurrency) {
    const chunk = staleDocs.slice(i, i + concurrency);
    const results = await Promise.allSettled(
      chunk.map((doc) =>
        db.runTransaction(async (tx) => {
          const fresh = await tx.get(doc.ref);
          const freshData = fresh.exists ? fresh.data() : undefined;
          if (!freshData || !isStaleUnpaidOrder(freshData, nowMs)) return false;
          tx.update(doc.ref, expireUnpaidUpdate(freshData));
          return true;
        }),
      ),
    );
    for (let j = 0; j < results.length; j++) {
      const result = results[j];
      if (result.status === 'fulfilled') {
        if (result.value) expired++;
      } else {
        failed++;
        logger.warn(`Failed to expire stale unpaid order ${chunk[j].id}; continuing sweep`, result.reason);
      }
    }
  }
  return { expired, failed };
}

/**
 * Daily sweep that expires abandoned GCash `AWAITING_PAYMENT` orders older
 * than 24 hours so they stop consuming active-order scan pages.
 *
 * Primary path drains oldest-first via the `(paymentStatus, timestamp)`
 * composite index (live in prod since the 2026-12-11 indexes deploy). When
 * that index is missing (FAILED_PRECONDITION) the sweep falls back to the
 * doc-ID cursor rotation so the run still completes instead of failing
 * every day. Expiry is re-checked per doc in a transaction on both paths,
 * so the ordering choice never affects correctness.
 */
async function sweepExpiredOrders(
  db: Firestore,
  nowMs: number,
  batchLimit: number,
  maxPages: number,
  concurrency: number,
): Promise<{ expired: number; failed: number }> {
  // Resume cursor (fallback path only). A read failure is non-fatal: fall
  // back to the document-ID start.
  let cursorId: string | null = null;
  try {
    const cursorSnap = await db.collection(SWEEP_CURSOR_COLLECTION).doc(SWEEP_CURSOR_DOC).get();
    const stored = cursorSnap.exists ? cursorSnap.data()?.lastDocId : undefined;
    if (typeof stored === 'string' && stored.length > 0) cursorId = stored;
  } catch (err) {
    logger.warn('Could not read stale-unpaid sweep cursor; starting from first document', err);
  }

  let oldestFirst = true;
  let fetched: Awaited<ReturnType<typeof fetchSweepPages>>;
  try {
    fetched = await fetchSweepPages({ db, batchLimit, maxPages, cursorId, oldestFirst: true });
  } catch (err) {
    if (!isMissingIndexError(err)) throw err;
    logger.warn('Stale-unpaid (paymentStatus, timestamp) index missing; falling back to doc-ID cursor sweep. Run `firebase deploy --only firestore:indexes` to enable oldest-first draining.');
    oldestFirst = false;
    fetched = await fetchSweepPages({ db, batchLimit, maxPages, cursorId, oldestFirst: false });
  }

  let expired = 0;
  let failed = 0;
  for (const pageDocs of fetched.pages) {
    const res = await expireDocs(db, pageDocs, nowMs, concurrency);
    expired += res.expired;
    failed += res.failed;
  }

  // Cursor bookkeeping.
  // - Fallback run that stopped on the page cap after a full page: persist
  //   the last scanned doc ID so tomorrow resumes past it.
  // - Any other run (fallback exhausted, or oldest-first succeeded): delete
  //   the cursor so the next run wraps to the first document / re-drains
  //   oldest-first from scratch. Leaving it would keep the fallback resuming
  //   mid-backlog forever.
  const lastScanned = fetched.pages.length
    ? fetched.pages[fetched.pages.length - 1]?.[fetched.pages[fetched.pages.length - 1].length - 1]
    : undefined;
  const cursorRef = db.collection(SWEEP_CURSOR_COLLECTION).doc(SWEEP_CURSOR_DOC);
  if (!oldestFirst && fetched.stoppedOnMaxPages && lastScanned) {
    await cursorRef
      .set({ lastDocId: lastScanned.id, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      .catch((err) => logger.warn('Could not persist stale-unpaid sweep cursor; next sweep restarts from first document', err));
  } else if (cursorId) {
    await cursorRef
      .delete()
      .catch((e) => {
        logger.warn('Could not clear stale-unpaid sweep cursor; next sweep resumes mid-backlog', e);
      });
  }

  return { expired, failed };
}

/**
 * Scans up to `MAX_PAGES * BATCH_LIMIT` `AWAITING_PAYMENT` orders and expires
 * those older than `STALE_UNPAID_AGE_MS`, isolating per-order transaction errors
 * so a single contended document cannot abort the rest of the sweep.
 */
export async function expireStaleUnpaidBatch(
  db: Firestore = getFirestore(),
  nowMs = Date.now(),
): Promise<{ expired: number; failed: number }> {
  return sweepExpiredOrders(db, nowMs, BATCH_LIMIT, MAX_PAGES, EXPIRE_CONCURRENCY);
}

/** Configurable form used by focused sweep tests. */
export async function sweepStaleUnpaidOrders(
  db: Firestore = getFirestore(),
  opts: { nowMs?: number; batchLimit?: number; maxPages?: number; concurrency?: number } = {},
): Promise<{ expired: number; failed: number }> {
  return sweepExpiredOrders(
    db,
    opts.nowMs ?? Date.now(),
    opts.batchLimit ?? BATCH_LIMIT,
    opts.maxPages ?? MAX_PAGES,
    Math.max(1, opts.concurrency ?? EXPIRE_CONCURRENCY),
  );
}

/**
 * Daily sweep that expires abandoned GCash `AWAITING_PAYMENT` orders older
 * than 24 hours so they stop consuming active-order scan pages. Drains
 * oldest-first via the `(paymentStatus, timestamp)` composite index (live
 * in prod); falls back to the doc-ID cursor rotation only while that index
 * is missing (DEPLOYMENT_STATE §8).
 */
export const expireStaleUnpaidOrders = onSchedule(
  {
    schedule: '0 3 * * *',
    timeZone: 'Asia/Manila',
    memory: '256MiB',
    timeoutSeconds: 540,
    maxInstances: 1,
  },
  async () => {
    const { expired, failed } = await expireStaleUnpaidBatch();
    if (expired > 0 || failed > 0) {
      logger.info(`Expired ${expired} stale AWAITING_PAYMENT order(s) (${failed} failed)`);
    }
  },
);
