import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore, Firestore, FieldValue, FieldPath } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { toIsoTimestamp } from './kds';

export const STALE_UNPAID_AGE_MS = 24 * 60 * 60 * 1000;
const BATCH_LIMIT = 200;
const MAX_PAGES = 10;
const EXPIRE_CONCURRENCY = 10;
/**
 * Rotating start cursor for the sweep (M2 interim, code-only): the query has
 * no `orderBy('timestamp')` (that needs the prod-gated `(paymentStatus,
 * timestamp)` index), so it pages in document-ID order — and restarting at
 * the first document every day means a >2,000-doc backlog's tail is never
 * scanned. Persisting the last scanned doc ID and resuming from there lets
 * successive daily sweeps cover different ID ranges; the durable fix is the
 * index + oldest-first ordering (DEPLOYMENT_STATE §8).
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

async function sweepExpiredOrders(
  db: Firestore,
  nowMs: number,
  batchLimit: number,
  maxPages: number,
  concurrency: number,
): Promise<{ expired: number; failed: number }> {
  let expired = 0;
  let failed = 0;
  let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  let stoppedOnMaxPages = false;

  // Resume from the persisted cursor so a >MAX_PAGES backlog is covered
  // across days instead of its tail starving forever (see SWEEP_CURSOR_DOC).
  // A read failure is non-fatal: fall back to the document-ID start.
  let cursorId: string | null = null;
  try {
    const cursorSnap = await db.collection(SWEEP_CURSOR_COLLECTION).doc(SWEEP_CURSOR_DOC).get();
    const stored = cursorSnap.exists ? cursorSnap.data()?.lastDocId : undefined;
    if (typeof stored === 'string' && stored.length > 0) cursorId = stored;
  } catch (err) {
    logger.warn('Could not read stale-unpaid sweep cursor; starting from first document', err);
  }

  for (let page = 0; page < maxPages; page++) {
    // `in` + orderBy('timestamp') would need a (paymentStatus, timestamp)
    // composite index, which is prod-gated (see DEPLOYMENT_STATE §8): keep the
    // single-field query runnable today and drain the backlog across days.
    let q = db
      .collection('orders')
      .where('paymentStatus', 'in', [...EXPIRABLE_PAYMENT_STATUSES])
      .limit(batchLimit);
    if (lastDoc) {
      q = q.startAfter(lastDoc);
    } else if (cursorId) {
      // A bare string cursor is a field-value boundary, which needs an
      // explicit order matching it; without `orderBy('__name__')` the
      // implicit-order builder has no field order to bind the value to.
      q = q.orderBy(FieldPath.documentId()).startAfter(cursorId);
    }
    const snap = await q.get();
    if (snap.empty) {
      // Cursor exhausted the backlog: wrap around next run. Clear it so the
      // next sweep starts at the first document again.
      if (cursorId) {
        await db.collection(SWEEP_CURSOR_COLLECTION).doc(SWEEP_CURSOR_DOC)
          .delete().catch((e) => {
            logger.warn('Could not clear stale-unpaid sweep cursor; next sweep resumes mid-backlog', e);
          });
      }
      break;
    }

    const staleDocs = snap.docs.filter((doc) => isStaleUnpaidOrder(doc.data(), nowMs));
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

    // Track the last scanned doc for every non-empty page, full or partial.
    lastDoc = snap.docs[snap.docs.length - 1];
    if (snap.docs.length < batchLimit) break;
    // A full page at the page cap means the backlog continues past this doc:
    // the only case where the cursor must be persisted (see below).
    if (page === maxPages - 1) stoppedOnMaxPages = true;
  }

  // Cursor bookkeeping. Persist the cursor ONLY when the sweep stopped on
  // the page cap after a full page — tomorrow resumes past the last scanned
  // doc. A partial page means the resumed segment was exhausted (the rest
  // of the backlog is empty), so delete the cursor and break: the next run
  // wraps to the first document. Leaving the cursor in place would rescan
  // the same tail segment forever while earlier ID ranges starve. The
  // empty-page case at the top of the loop already wraps the same way.
  // Best-effort throughout: a failed cursor write only costs coverage,
  // never correctness.
  if (stoppedOnMaxPages && lastDoc) {
    await db.collection(SWEEP_CURSOR_COLLECTION).doc(SWEEP_CURSOR_DOC)
      .set({ lastDocId: lastDoc.id, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      .catch((err) => logger.warn('Could not persist stale-unpaid sweep cursor; next sweep restarts from first document', err));
  } else if (cursorId && lastDoc) {
    await db.collection(SWEEP_CURSOR_COLLECTION).doc(SWEEP_CURSOR_DOC)
      .delete().catch((e) => {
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
 * Daily sweep that expires abandoned GCash `AWAITING_PAYMENT` orders older than
 * 24 hours so they stop consuming active-order scan pages. Uses a single-field
 * equality query (`paymentStatus in [...]`) with cursor pagination to stay
 * runnable without a composite index; oldest-first draining needs the
 * prod-gated (paymentStatus, timestamp) index (DEPLOYMENT_STATE §8).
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
