import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { requireStaffAsync, validDocId, cleanStr, optStr } from '../util/security';
import { finiteNumber, isMissingIndexError } from '../util';
import { isDailyStatsBackfilled } from '../reporting/daily_stats';

export const KDS_COLLECTION = 'kds_orders';
export const KDS_MIRROR_TTL_MS = 10 * 24 * 60 * 60 * 1000;

const VALID_STATUSES = ['Pending', 'Preparing', 'Ready', 'Completed', 'Cancelled'];
const ALLOWED_STATUS_TRANSITIONS: Record<string, ReadonlySet<string>> = {
  Pending: new Set(['Pending', 'Preparing', 'Ready', 'Completed', 'Cancelled']),
  Preparing: new Set(['Preparing', 'Ready', 'Completed', 'Cancelled']),
  Ready: new Set(['Ready', 'Completed', 'Cancelled']),
  Completed: new Set(['Completed']),
  Cancelled: new Set(['Cancelled']),
};
const EPOCH_ISO = '1970-01-01T00:00:00.000Z';
const MAX_ORDERS_LIMIT = 200;
/**
 * Hard ceiling on documents one `getActiveOrders` call may scan. The
 * unordered fallback filters closed and unpaid orders in memory when the
 * composite index is missing, so this ceiling has to sit well above a busy
 * week's order count or older still-active orders silently drop off the
 * kitchen board.
 */
export const MAX_SCAN_DOCS = 2000;

/**
 * How long a missing `(status, ts)` verdict is trusted before the ordered
 * fast path is retried. The index is declared in firestore.indexes.json and
 * LIVE in production (verified 2026-12-11 via check:indexes-drift; see
 * DEPLOYMENT_STATE.md §8 item 7). The missing-index verdict + unordered
 * fallback below are retained as a safety net for environments where the
 * index is absent (fresh projects, emulator-less deploys): while missing,
 * every `getActiveOrders(includeCompleted:false)` poll would otherwise pay
 * a FAILED_PRECONDITION attempt plus the 2,001-doc unordered read — ~10×
 * the indexed path — every 20s per polling tablet. 10 minutes bounds how
 * long a freshly deployed index stays unused on warm instances.
 */
export const KDS_MISSING_INDEX_CACHE_MS = 10 * 60 * 1000;

const kdsIndexMissingUntil = { map: new WeakMap<object, number>() };

/** Test hook: clears the per-db missing-index verdicts. */
export function resetKdsIndexMissingCache(): void {
  // WeakMap has no iteration; dropping the map object is the only reset.
  // Reassigning the binding is fine because lookups always read through it.
  kdsIndexMissingUntil.map = new WeakMap<object, number>();
}

/** Validates whether an order can transition from `currentStatus` to `nextStatus`. */
export function isAllowedStatusTransition(currentStatus: string, nextStatus: string): boolean {
  const allowed = Object.prototype.hasOwnProperty.call(ALLOWED_STATUS_TRANSITIONS, currentStatus)
    ? ALLOWED_STATUS_TRANSITIONS[currentStatus]
    : undefined;
  return Boolean(allowed && allowed.has(nextStatus));
}

/**
 * Builds the Firestore update patch for `updateOrderStatus`, returning `null`
 * when no write is needed. Never overwrites an already-recorded cancellation
 * reason on a duplicate `Cancelled -> Cancelled` call.
 */
export function buildStatusUpdate(
  currentData: Record<string, any> | undefined,
  nextStatus: string,
  cancellationReason: string,
): Record<string, any> | null {
  const currentStatus = String(currentData?.status || 'Pending');
  const existingReason = typeof currentData?.cancellationReason === 'string'
    ? currentData.cancellationReason.trim()
    : '';
  if (currentStatus === nextStatus) {
    if (nextStatus === 'Cancelled' && cancellationReason && !existingReason) {
      return { status: nextStatus, cancellationReason, statusUpdatedAt: FieldValue.serverTimestamp() };
    }
    return null;
  }
  const update: Record<string, any> = { status: nextStatus, statusUpdatedAt: FieldValue.serverTimestamp() };
  if (cancellationReason) update.cancellationReason = cancellationReason;
  return update;
}

/** Computes a page size for `getActiveOrders` that minimizes over-fetching and never overshoots the scan ceiling. */
export function pageSizeForActiveOrders(
  maxDocs: number,
  includeCompleted: boolean,
  remainingScanBudget = MAX_SCAN_DOCS,
): number {
  const budget = Math.max(1, Math.trunc(remainingScanBudget));
  const base = includeCompleted
    ? Math.min(Math.max(maxDocs + 10, 20), MAX_ORDERS_LIMIT)
    : Math.min(Math.max(maxDocs * 2, 50), MAX_ORDERS_LIMIT);
  return Math.min(base, budget);
}

/** Clamps an optional caller-supplied limit to [1, 200], defaulting to 200. */
export function clampOrdersLimit(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1) return MAX_ORDERS_LIMIT;
  return Math.min(n, MAX_ORDERS_LIMIT);
}

/** Converts Firestore timestamps or ISO strings deterministically without crashing on invalid dates. */
export function toIsoTimestamp(raw: unknown): string {
  const fromObj = (raw as { toDate?: () => Date } | null | undefined)?.toDate?.();
  if (fromObj instanceof Date && !Number.isNaN(fromObj.getTime())) {
    return fromObj.toISOString();
  }
  if (typeof raw === 'string') {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return EPOCH_ISO;
}

/** Excludes unpaid/failed online GCash checkouts from the kitchen display until payment clears. */
export function isOrderVisibleInKds(d: FirebaseFirestore.DocumentData): boolean {
  const method = String(d.paymentMethod || '').toLowerCase();
  const status = String(d.paymentStatus || '');
  return method !== 'gcash' || status === 'PAID';
}

const nonNegFinite = (v: unknown): number => {
  const n = finiteNumber(v);
  return n > 0 ? n : 0;
};
const itemQty = (i: any): number => nonNegFinite(i?.quantity) || nonNegFinite(i?.qty);
const countItems = (items: unknown): number => Array.isArray(items)
  ? items.reduce((sum: number, item: any) => sum + itemQty(item), 0)
  : 0;

/** Manual fees a staff member put on the order, in the shape the board renders. */
const projectFees = (raw: unknown): Array<{ label: string; amount: number }> => {
  if (!Array.isArray(raw)) return [];
  const fees: Array<{ label: string; amount: number }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const label = String((entry as any).label ?? '').trim();
    const amount = nonNegFinite((entry as any).amount);
    if (label && amount > 0) fees.push({ label, amount });
  }
  return fees;
};

/** Board sort/elapsed key for a stored order: paid time when paid after placement. */
const sortTimeIso = (d: FirebaseFirestore.DocumentData): string => {
  const base = toIsoTimestamp(d.timestamp);
  const paidAtMs = typeof d.paidAt === 'string' ? Date.parse(d.paidAt) : NaN;
  return Number.isFinite(paidAtMs) && paidAtMs > Date.parse(base)
    ? new Date(paidAtMs).toISOString()
    : base;
};

// #17: trimmed projection — only what the KDS screen renders. Never ...data.
export const projectOrder = (id: string, d: FirebaseFirestore.DocumentData) => {
  const rawItems = Array.isArray(d.items) ? d.items : [];
  return {
    id,
    orderNumber: d.orderId || d.orderNumber || id,
    customerName: d.customerName || '',
    customerPhone: d.customerPhone || '',
    customerAddress: d.customerAddress || '',
    lat: typeof d.lat === 'number' && Number.isFinite(d.lat) && Math.abs(d.lat) <= 90 ? d.lat : null,
    lng: typeof d.lng === 'number' && Number.isFinite(d.lng) && Math.abs(d.lng) <= 180 ? d.lng : null,
    deliveryFee: nonNegFinite(d.deliveryFee),
    paymentMethod: String(d.paymentMethod || 'Cash'),
    paymentStatus: String(d.paymentStatus || 'NOT PAID'),
    entryType: String(d.entryType || ''),
    items: rawItems.map((i: any) => {
      const qty = itemQty(i);
      return {
        name: String(i?.name || ''),
        variant: String(i?.variant || ''),
        qty,
        quantity: qty,
        price: nonNegFinite(i?.price),
      };
    }),
    itemsCount: rawItems.reduce((s: number, i: any) => s + itemQty(i), 0),
    total: nonNegFinite(d.totalAmount),
    fees: projectFees(d.fees),
    feesTotal: nonNegFinite(d.feesTotal),
    type: String(d.type || ''),
    status: String(d.status || 'Pending'),
    timestamp: toIsoTimestamp(d.timestamp),
    sortTime: sortTimeIso(d),
  };
};

/** Kitchen-screen mirror doc: the same trimmed projection the callable returns, plus a queryable time. */
export function kdsMirrorDoc(id: string, data: FirebaseFirestore.DocumentData) {
  const baseTs = data.timestamp instanceof Timestamp
    ? data.timestamp
    : Timestamp.fromDate(new Date(toIsoTimestamp(data.timestamp)));
  const paidAtMs = typeof data.paidAt === 'string' ? Date.parse(data.paidAt) : NaN;
  const ts = Number.isFinite(paidAtMs) && paidAtMs > baseTs.toMillis()
    ? Timestamp.fromMillis(paidAtMs)
    : baseTs;
  return { ...projectOrder(id, data), ts };
}

/** Full `kds_orders/{id}` write payload including event ordering watermark and TTL expiry. */
export function buildKdsMirrorWrite(
  id: string,
  data: FirebaseFirestore.DocumentData,
  sourceEventMs: number,
) {
  return {
    ...kdsMirrorDoc(id, data),
    sourceEventMs,
    sourceEventAt: FieldValue.serverTimestamp(),
    expireAt: Timestamp.fromMillis(sourceEventMs + KDS_MIRROR_TTL_MS),
  };
}

/** Returns a persisted non-negative numeric item count, or null when absent/invalid. */
export function validStoredItemsCount(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

/** Lightweight summary projection for dashboard tiles without items[] or customer PII. */
export const projectOrderSummary = (
  id: string,
  d: FirebaseFirestore.DocumentData,
  legacyItemsCount?: number,
) => {
  const storedItemsCount = validStoredItemsCount(d.itemsCount);
  const fallbackItemsCount = typeof legacyItemsCount === 'number'
    && Number.isFinite(legacyItemsCount)
    && legacyItemsCount >= 0
    ? legacyItemsCount
    : countItems(d.items);
  return {
    id,
    orderNumber: d.orderId || d.orderNumber || id,
    customerName: d.customerName || '',
    paymentMethod: String(d.paymentMethod || 'Cash'),
    paymentStatus: String(d.paymentStatus || 'NOT PAID'),
    entryType: String(d.entryType || ''),
    itemsCount: storedItemsCount !== null ? storedItemsCount : fallbackItemsCount,
    total: nonNegFinite(d.totalAmount),
    type: String(d.type || ''),
    status: String(d.status || 'Pending'),
    timestamp: toIsoTimestamp(d.timestamp),
  };
};

export const SUMMARY_ORDER_FIELDS = [
  'orderId',
  'orderNumber',
  'customerName',
  'paymentMethod',
  'paymentStatus',
  'entryType',
  'itemsCount',
  'totalAmount',
  'type',
  'status',
  'timestamp',
] as const;

const SUMMARY_KDS_FIELDS = [
  'orderNumber',
  'customerName',
  'paymentMethod',
  'paymentStatus',
  'entryType',
  'itemsCount',
  'total',
  'type',
  'status',
  'timestamp',
  'ts',
] as const;

/** Strips KDS mirror metadata so callable responses match `projectOrder` shape. */
export function projectKdsMirrorOrder(id: string, d: FirebaseFirestore.DocumentData) {
  return {
    id,
    orderNumber: d.orderNumber || id,
    customerName: d.customerName || '',
    customerPhone: d.customerPhone || '',
    customerAddress: d.customerAddress || '',
    lat: typeof d.lat === 'number' && Number.isFinite(d.lat) && Math.abs(d.lat) <= 90 ? d.lat : null,
    lng: typeof d.lng === 'number' && Number.isFinite(d.lng) && Math.abs(d.lng) <= 180 ? d.lng : null,
    deliveryFee: nonNegFinite(d.deliveryFee),
    paymentMethod: String(d.paymentMethod || 'Cash'),
    paymentStatus: String(d.paymentStatus || 'NOT PAID'),
    entryType: String(d.entryType || ''),
    items: Array.isArray(d.items) ? d.items : [],
    itemsCount: validStoredItemsCount(d.itemsCount) ?? countItems(d.items),
    total: nonNegFinite(d.total),
    fees: projectFees(d.fees),
    feesTotal: nonNegFinite(d.feesTotal),
    type: String(d.type || ''),
    status: String(d.status || 'Pending'),
    timestamp: toIsoTimestamp(d.timestamp ?? d.ts),
    sortTime: d.ts !== undefined ? toIsoTimestamp(d.ts) : sortTimeIso(d),
  };
}

/** Lightweight summary projection directly from a `kds_orders` mirror doc. */
export function projectKdsMirrorSummary(id: string, d: FirebaseFirestore.DocumentData) {
  return {
    id,
    orderNumber: d.orderNumber || id,
    customerName: d.customerName || '',
    paymentMethod: String(d.paymentMethod || 'Cash'),
    paymentStatus: String(d.paymentStatus || 'NOT PAID'),
    entryType: String(d.entryType || ''),
    itemsCount: validStoredItemsCount(d.itemsCount) ?? 0,
    total: nonNegFinite(d.total),
    type: String(d.type || ''),
    status: String(d.status || 'Pending'),
    timestamp: toIsoTimestamp(d.timestamp ?? d.ts),
  };
}

const LEGACY_ITEM_COUNT_BATCH_SIZE = 100;

export async function getLegacyItemCounts(
  db: FirebaseFirestore.Firestore,
  docs: FirebaseFirestore.QueryDocumentSnapshot[],
): Promise<Map<string, number>> {
  const legacyDocs = docs.filter((doc) => validStoredItemsCount(doc.get('itemsCount')) === null);
  const counts = new Map<string, number>();
  for (let i = 0; i < legacyDocs.length; i += LEGACY_ITEM_COUNT_BATCH_SIZE) {
    const batch = legacyDocs.slice(i, i + LEGACY_ITEM_COUNT_BATCH_SIZE);
    const snapshots = await db.getAll(...batch.map((doc) => doc.ref), { fieldMask: ['items'] });
    for (const snapshot of snapshots) {
      if (snapshot.exists) counts.set(snapshot.id, countItems(snapshot.get('items')));
    }
  }
  return counts;
}

/** True when applying the call would actually change the stored order. */
export interface StatusChangeOutcome {
  changed: boolean;
  previousStatus: string;
}

/**
 * Applies one status transition inside a transaction and answers for the
 * document it just read, so caller responses and logs can be derived from the
 * committed outcome rather than from the request.
 */
export async function applyOrderStatus(
  db: Pick<FirebaseFirestore.Firestore, 'runTransaction'>,
  orderRef: FirebaseFirestore.DocumentReference,
  status: string,
  cancellationReason: string,
  mirrorRef?: FirebaseFirestore.DocumentReference,
): Promise<StatusChangeOutcome> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) {
      throw new HttpsError('not-found', 'Order not found');
    }
    const currentData = snap.data();
    const currentStatus = String(currentData?.status || 'Pending');
    if (!isAllowedStatusTransition(currentStatus, status)) {
      throw new HttpsError(
        'failed-precondition',
        `Cannot transition order from ${currentStatus} to ${status}`,
      );
    }
    const update = buildStatusUpdate(currentData, status, cancellationReason);
    if (!update) return { changed: false, previousStatus: currentStatus };
    tx.update(orderRef, update);
    if (mirrorRef) {
      const merged = { ...(currentData ?? {}), ...update };
      if (isOrderVisibleInKds(merged)) {
        tx.set(mirrorRef, buildKdsMirrorWrite(orderRef.id, merged, Date.now()));
      }
    }
    return { changed: true, previousStatus: currentStatus };
  });
}

/**
 * Fetches active (and optionally completed) kitchen orders, preferring the
 * pre-filtered `kds_orders` mirror when derived views are backfilled and
 * falling back to scanning `orders` otherwise.
 */
export async function fetchActiveOrders(
  db: FirebaseFirestore.Firestore,
  opts: {
    includeCompleted: boolean;
    summaryOnly: boolean;
    maxDocs: number;
    nowMs?: number;
    useMirror?: boolean;
  },
): Promise<{ orders: Record<string, any>[]; scanned: number; truncated: boolean }> {
  const { includeCompleted, summaryOnly, maxDocs } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  // 7-day lookback so yesterday's active and history orders are never cut off
  const lookbackThreshold = new Date(nowMs - 7 * 24 * 60 * 60 * 1000);
  const useMirror = opts.useMirror ?? await isDailyStatsBackfilled(db);
  // Docs the fast path already read count against the fallthrough scan
  // budget, so a truncation never reads a second MAX_SCAN_DOCS worth.
  let prescanned = 0;

  // Fast path: active-only KDS queries prefer the composite `(status, ts)`
  // index (declared in firestore.indexes.json) ordered newest-first, capped
  // at the caller's limit plus one sentinel so the KDS board poll
  // (`includeCompleted: false`, kds-feed.ts — the dashboard's
  // includeCompleted:true calls never reach this path) stops reading after
  // the newest page instead of every active mirror (the unordered
  // single-field form read up to MAX_SCAN_DOCS + 1 docs per poll). The index
  // is LIVE in production (verified 2026-12-11 via check:indexes-drift; see
  // DEPLOYMENT_STATE.md §8 item 7); the missing-index fallback below is a
  // safety net for environments where it is absent (fresh projects), reading
  // the full active window exactly as before.
  if (useMirror && !includeCompleted) {
    const fastPathLimit = maxDocs + 1;
    const fastPath = async (ordered: boolean) => {
      let q = db.collection(KDS_COLLECTION)
        .where('status', 'in', ['Pending', 'Preparing', 'Ready']);
      if (ordered) q = q.orderBy('ts', 'desc');
      q = q.limit(ordered ? fastPathLimit : MAX_SCAN_DOCS + 1);
      if (summaryOnly) {
        q = q.select(...SUMMARY_KDS_FIELDS);
      }
      return q.get();
    };
    let snapshot: FirebaseFirestore.QuerySnapshot | null = null;
    let orderedFastPath = true;
    // While a missing-index verdict is cached for this db, skip the doomed
    // ordered attempt entirely (see KDS_MISSING_INDEX_CACHE_MS).
    const indexMissingUntil = kdsIndexMissingUntil.map.get(db) ?? 0;
    if (indexMissingUntil > nowMs) {
      orderedFastPath = false;
    } else {
      try {
        snapshot = await fastPath(true);
      } catch (err) {
        if (!isMissingIndexError(err)) throw err;
        kdsIndexMissingUntil.map.set(db, nowMs + KDS_MISSING_INDEX_CACHE_MS);
        logger.warn('getActiveOrders (status, ts) index missing; falling back to unordered fast path. Run `firebase deploy --only firestore:indexes` to enable the bounded indexed fast path.');
        orderedFastPath = false;
      }
    }
    if (!snapshot) {
      snapshot = await fastPath(false);
    }
    prescanned = snapshot.docs.length;
    const lookbackMs = lookbackThreshold.getTime();
    // Firestore never returns more docs than its limit, so the ordered path
    // (limit = maxDocs + 1) detects overflow by hitting the sentinel: exactly
    // maxDocs + 1 docs means at least one more active order exists. The
    // unordered fallback keeps the scan-budget comparison; it is ordered by
    // nothing, so its subset cannot be served when truncated.
    const snapshotTruncated = orderedFastPath
      ? snapshot.docs.length > maxDocs
      : snapshot.docs.length > MAX_SCAN_DOCS;
    if (!snapshotTruncated || orderedFastPath) {
      const eligible = snapshot.docs
        .map((doc) => {
          const data = doc.data();
          const sortMs = Date.parse(toIsoTimestamp(data.ts ?? data.timestamp));
          return {
            hasMirrorTs: data.ts !== undefined,
            sortMs: Number.isFinite(sortMs) ? sortMs : 0,
            projected: summaryOnly
              ? projectKdsMirrorSummary(doc.id, data)
              : projectKdsMirrorOrder(doc.id, data),
          };
        })
        .filter((entry) => !entry.hasMirrorTs || entry.sortMs >= lookbackMs)
        .sort((a, b) => b.sortMs - a.sortMs);
      const activeOrders = eligible.slice(0, maxDocs).map((entry) => entry.projected);
      // Truncation is about the board actually being cut, not the raw
      // snapshot: a maxDocs+1 snapshot whose sentinel (oldest, since the
      // ordered path is ts-desc) falls outside the 7-day lookback served a
      // complete maxDocs set — reporting truncated would engage the
      // partial-board banner and poll backoff for nothing (audit F10).
      const truncated = orderedFastPath
        ? snapshotTruncated && eligible.length > maxDocs
        : snapshotTruncated;
      return { orders: activeOrders, scanned: snapshot.docs.length, truncated };
    }
    // L2: the unordered fallback read the whole scan budget. Instead of
    // paying a second ts-ordered page on every poll (the old fallthrough —
    // a missing `(status, ts)` index already costs ~2,001 reads/poll, and the
    // fallthrough scan + covering poll doubles the bill while truncating
    // silently), serve the newest-first page of the just-read subset right
    // here with truncated=true: the board banner + poll backoff engage, the
    // freshest tickets stay visible, and the call costs one page. (An
    // ordered-maxDocs overflow takes the same serve-newest-page exit above.)
    const eligible = snapshot.docs
      .map((doc) => {
        const data = doc.data();
        const sortMs = Date.parse(toIsoTimestamp(data.ts ?? data.timestamp));
        return {
          hasMirrorTs: data.ts !== undefined,
          sortMs: Number.isFinite(sortMs) ? sortMs : 0,
          projected: summaryOnly
            ? projectKdsMirrorSummary(doc.id, data)
            : projectKdsMirrorOrder(doc.id, data),
        };
      })
      .filter((entry) => !entry.hasMirrorTs || entry.sortMs >= lookbackMs)
      .sort((a, b) => b.sortMs - a.sortMs);
    const activeOrders = eligible.slice(0, maxDocs).map((entry) => entry.projected);
    logger.warn(
      `getActiveOrders unordered fast path truncated; serving newest-first subset (scanned ${snapshot.docs.length}, returned ${activeOrders.length})`,
      { scanned: snapshot.docs.length },
    );
    return { orders: activeOrders, scanned: snapshot.docs.length, truncated: true };
  }

  const orders: Record<string, any>[] = [];
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  let scanned = prescanned;
  // The unordered fast path only falls through when it truncated at the scan
  // budget, so the scan below starts at (or just past) the budget. It may still make ONE page of reads:
  // the page size is bounded by maxDocs, and serving the newest tickets (with
  // truncated=true) beats blanking the board on every poll while the live
  // window is oversized. Worst case is 2001 + pageSize reads, not 2001 + 2000.
  let truncated = prescanned > MAX_SCAN_DOCS;
  let fallthroughPages = 0;

  while (orders.length < maxDocs) {
    // Every iteration either stops or advances the cursor by a whole page, so
    // this budget is the only termination guard the scan needs.
    const overBudget = scanned >= MAX_SCAN_DOCS && fallthroughPages >= 1;
    if (overBudget) {
      truncated = true;
      break;
    }
    // On the first fallthrough page the remaining budget is <= 0 by
    // construction (the fast path already read MAX_SCAN_DOCS + 1), which
    // would clamp the page size to 1; pass the full budget so the
    // maxDocs-derived base page size applies. The overBudget gate above
    // still stops the scan after that one page.
    const pageSize = pageSizeForActiveOrders(
      maxDocs,
      includeCompleted,
      fallthroughPages === 0 ? MAX_SCAN_DOCS : MAX_SCAN_DOCS - scanned,
    );
    let q = useMirror
      ? db.collection(KDS_COLLECTION)
          .where('ts', '>=', Timestamp.fromDate(lookbackThreshold))
          .orderBy('ts', 'desc')
          .limit(pageSize)
      : db.collection('orders')
          .where('timestamp', '>=', lookbackThreshold)
          .orderBy('timestamp', 'desc')
          .limit(pageSize);
    if (summaryOnly) {
      q = useMirror ? q.select(...SUMMARY_KDS_FIELDS) : q.select(...SUMMARY_ORDER_FIELDS);
    }
    if (cursor) q = q.startAfter(cursor);
    const snapshot = await q.get();
    if (snapshot.empty) break;
    scanned += snapshot.docs.length;
    fallthroughPages += 1;

    const eligibleDocs = snapshot.docs
      .filter((doc) => {
        const data = doc.data();
        if (!useMirror && !isOrderVisibleInKds(data)) return false;
        const status = data.status || 'Pending';
        return includeCompleted || (status !== 'Completed' && status !== 'Cancelled');
      })
      .slice(0, maxDocs - orders.length);

    if (useMirror) {
      for (const doc of eligibleDocs) {
        const data = doc.data();
        orders.push(summaryOnly
          ? projectKdsMirrorSummary(doc.id, data)
          : projectKdsMirrorOrder(doc.id, data));
      }
    } else {
      const legacyItemCounts = summaryOnly
        ? await getLegacyItemCounts(db, eligibleDocs)
        : new Map<string, number>();
      for (const doc of eligibleDocs) {
        const data = doc.data();
        orders.push(summaryOnly
          ? projectOrderSummary(doc.id, data, legacyItemCounts.get(doc.id))
          : projectOrder(doc.id, data));
      }
    }

    if (snapshot.docs.length < pageSize) break;
    cursor = snapshot.docs[snapshot.docs.length - 1];
  }
  return { orders, scanned, truncated };
}

// 120s: the client allows 150s (kds-feed/dashboard), so a slow-but-finite
// scan completes client-side too and caches — no timeout racing the
// platform kill at the same moment.
export const getActiveOrders = onCall({ timeoutSeconds: 120 }, async (request) => {
  await requireStaffAsync(request); // #6 + #7 (+ live-session revocation, P1-3)
  const includeCompleted = request.data?.includeCompleted === true;
  const summaryOnly = request.data?.summaryOnly === true;
  const maxDocs = clampOrdersLimit(request.data?.limit);
  // KDS revocation heartbeat (kds-feed.ts): the client discards the body
  // and only needs the revocation check above to have run. Short-circuit
  // before any Firestore scan — off the ordered fast path a `limit:1` call
  // could still read up to MAX_SCAN_DOCS+1 docs (unordered fallback) or
  // page the fallthrough scan, so the scan must not run at all here. Only
  // the heartbeat sends this exact shape (dashboard uses limit 10).
  if (summaryOnly && maxDocs === 1) {
    return { success: true, orders: [], scanned: 0, truncated: false };
  }
  const db = getFirestore();
  try {
    const { orders, scanned, truncated } = await fetchActiveOrders(db, {
      includeCompleted,
      summaryOnly,
      maxDocs,
    });
    if (truncated) {
      logger.warn(
        `getActiveOrders stopped after scanning ${scanned} orders without filling ${maxDocs} slots; some active orders are not on the board`,
        { scanned, returned: orders.length, summaryOnly, includeCompleted },
      );
    }
    return { success: true, orders, scanned, truncated };
  } catch (error: any) {
    logger.error('Error fetching active orders:', error);
    throw new HttpsError('internal', 'Failed to fetch active orders');
  }
});

// 120s: the client allows 150s (kds.ts) — a cold instance that commits
// near the timeout must not read as "failed" to staff.
export const updateOrderStatus = onCall({ timeoutSeconds: 120 }, async (request) => {
  await requireStaffAsync(request, { failClosedOnInconclusive: true }); // #6 + #7 (+ live-session revocation, P1-3)
  const orderId = validDocId(request.data?.orderId, 'orderId'); // #13
  const status = cleanStr(request.data?.status, 32, 'status'); // #14
  if (!VALID_STATUSES.includes(status)) throw new HttpsError('invalid-argument', 'Invalid status'); // #8
  const cancellationReason = status === 'Cancelled' ? optStr(request.data?.cancellationReason, 200) : '';

  const db = getFirestore();
  try {
    const orderRef = db.collection('orders').doc(orderId);
    const mirrorRef = db.collection(KDS_COLLECTION).doc(orderId);
    const outcome = await applyOrderStatus(db, orderRef, status, cancellationReason, mirrorRef);
    if (outcome.changed) {
      logger.info(`Order ${orderId} status updated from ${outcome.previousStatus} to ${status}`);
    } else {
      logger.info(`Order ${orderId} already ${status}; no write needed`);
    }
    return { success: true, changed: outcome.changed };
  } catch (error: any) {
    if (error instanceof HttpsError) throw error;
    if (error?.code === 5 || error?.code === 'not-found') {
      throw new HttpsError('not-found', 'Order not found');
    }
    logger.error(`Error updating order ${orderId} status:`, error);
    throw new HttpsError('internal', 'Failed to update order status');
  }
});
