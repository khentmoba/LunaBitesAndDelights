import { FieldPath, FieldValue, Firestore, Query, QueryDocumentSnapshot, QuerySnapshot } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import * as logger from 'firebase-functions/logger';
import { itemKey, isCountableOrder, finiteNumber, phtDateLabel, ChannelBucket } from '../util';

export const STATS_META_DOC = 'stats_meta/dailyStats';
export const BACKFILL_CACHE_TTL_MS = 5 * 60 * 1000;
export const FALLBACK_PAGE_SIZE = 1000;
/**
 * Pages one pre-backfill fallback scan may read. 20 was the original ceiling
 * (20,000 orders); the lifetime report keeps its own 20-page bound because a
 * single staff click must stay inside the 120s callable timeout. Daily scans
 * run on the same bounded per-call budget and fail loud past it rather than
 * silently understating a day.
 */
export const MAX_FALLBACK_PAGES = 20;

// Keyed by Firestore handle: a flag learned from one database must not be
// reused for another `db` (tests and multi-project instances share this
// module). Mirrors menuConfigCacheByDb in functions/src/menu/overrides.ts.
// WeakMap has no iteration, so also track live entries for the test reset.
type BackfillCacheEntry = { backfilledCachedUntil: number; notBackfilledCachedUntil: number };
const backfillCacheByDb = new WeakMap<object, BackfillCacheEntry>();
const liveBackfillCaches = new Set<BackfillCacheEntry>();

function backfillCacheFor(db: object): BackfillCacheEntry {
  let entry = backfillCacheByDb.get(db);
  if (!entry) {
    entry = { backfilledCachedUntil: 0, notBackfilledCachedUntil: 0 };
    backfillCacheByDb.set(db, entry);
    liveBackfillCaches.add(entry);
  }
  return entry;
}

/**
 * Bounded cursor-paginated scan of one day's orders, used only by the legacy
 * fallback while dailyStats is not backfilled. Caps both memory and Firestore
 * reads so a busy day (or a repeated staff analytics call) cannot grow without limit.
 *
 * Scans in document-ID order and keeps the docs whose derived day
 * (`orderDateLabel`, which falls back to the PHT day of `timestamp` when
 * `dateLabel` is absent/malformed) equals `dateLabel` (P2-1), preserving
 * the old behaviour of returning every order of the day (countability is
 * the callers' filter). A `where('dateLabel', '==', ...)` query silently
 * missed legacy orders with no stored dateLabel, understating analytics
 * and the daily Telegram report while the lifetime fallback counted them.
 * Mirrors lifetime_report.ts's bounded doc-ID scan; the derived-views
 * backfill retires this path entirely.
 */
/**
 * Fields the fallback paths actually read (`orderDateLabel` needs
 * `dateLabel`/`timestamp`; `contributionOf`/`isCountableOrder` and the
 * aggregator need status/payment fields, totals, and items). `.select()`
 * projection cuts the bytes read by every pre-backfill fallback scan; the
 * KDS fallback deliberately does NOT project (it renders full order docs).
 */
export const FALLBACK_ORDER_FIELDS = [
  'dateLabel', 'timestamp', 'status', 'paymentMethod', 'paymentStatus',
  'type', 'entryType', 'totalAmount', 'items',
];

export async function scanOrdersForDate(
  db: Firestore,
  dateLabel: string,
): Promise<QueryDocumentSnapshot[]> {
  if (fallbackScanCircuitOpen(db)) {
    throw new HttpsError(
      'failed-precondition',
      'Order history exceeds fallback scan limit. Run backfill-derived-views to enable dailyStats.',
    );
  }
  const base: Query = db.collection('orders').orderBy(FieldPath.documentId()).select(...FALLBACK_ORDER_FIELDS);
  const docs: QueryDocumentSnapshot[] = [];
  let lastDoc: QueryDocumentSnapshot | null = null;
  for (let page = 0; page < MAX_FALLBACK_PAGES; page++) {
    const pageQuery: Query = lastDoc
      ? base.startAfter(lastDoc).limit(FALLBACK_PAGE_SIZE)
      : base.limit(FALLBACK_PAGE_SIZE);
    const snap: QuerySnapshot = await pageQuery.get();
    for (const doc of snap.docs) {
      if (orderDateLabel(doc.data()) === dateLabel) docs.push(doc);
    }
    if (snap.size < FALLBACK_PAGE_SIZE) return docs;
    lastDoc = snap.docs[snap.docs.length - 1];
  }
  tripFallbackScanCircuit(db);
  throw new HttpsError(
    'failed-precondition',
    'Order history exceeds fallback scan limit. Run backfill-derived-views to enable dailyStats.',
  );
}

export const BACKFILL_NEGATIVE_CACHE_TTL_MS = 30_000;
/**
 * M6: after a pre-backfill fallback scan hits the page ceiling and throws
 * `failed-precondition`, cache that verdict per-db for this window so the
 * next dashboard/analytics mount fails loud immediately instead of paying
 * another up-to-20,000-read scan first (a deleted/reset marker re-exposed
 * the full scan on every call; the 30s negative cache above only skips the
 * metadata read). Mirrors the KDS missing-index breaker.
 */
export const FALLBACK_SCAN_CIRCUIT_MS = 10 * 60 * 1000;
const fallbackCircuitUntilByDb = new WeakMap<object, number>();

/** True while a fallback-scan `failed-precondition` verdict is circuit-broken for `db`. */
export function fallbackScanCircuitOpen(db: object, nowMs = Date.now()): boolean {
  return (fallbackCircuitUntilByDb.get(db) ?? 0) > nowMs;
}

/** Opens the fallback-scan circuit breaker for `db` (called where the scan throws). */
export function tripFallbackScanCircuit(db: object, nowMs = Date.now()): void {
  fallbackCircuitUntilByDb.set(db, nowMs + FALLBACK_SCAN_CIRCUIT_MS);
  logger.error(
    'Pre-backfill fallback scan exceeded its page ceiling; circuit-breaking it for 10 minutes instead of re-scanning on every report call. Run backfill-derived-views to enable dailyStats (DEPLOYMENT_STATE.md §8).',
  );
}

// No reset helper: the breaker is WeakMap-keyed per db, so tests use fresh
// db handles (there is no iteration to clear — see the sibling caches).

/**
 * Caches `stats_meta/dailyStats.backfilledAt` for a bounded TTL (5m once true,
 * 30s once false) to skip redundant reads on warm instances while still
 * observing resets and the first backfill. Caching the false result avoids a
 * metadata read on every analytics/KDS call before backfill has run.
 */
export async function isDailyStatsBackfilled(
  db: Pick<Firestore, 'doc'>,
  nowMs = Date.now(),
): Promise<boolean> {
  const cache = backfillCacheFor(db);
  if (nowMs < cache.backfilledCachedUntil) return true;
  if (nowMs < cache.notBackfilledCachedUntil) return false;
  const snap = await db.doc(STATS_META_DOC).get();
  if (snap.exists && snap.get('backfilledAt')) {
    cache.backfilledCachedUntil = nowMs + BACKFILL_CACHE_TTL_MS;
    cache.notBackfilledCachedUntil = 0;
    return true;
  }
  cache.backfilledCachedUntil = 0;
  cache.notBackfilledCachedUntil = nowMs + BACKFILL_NEGATIVE_CACHE_TTL_MS;
  return false;
}

/** Resets every per-db backfill cache (used by tests). */
export function resetBackfillCache(): void {
  for (const entry of liveBackfillCaches) {
    entry.backfilledCachedUntil = 0;
    entry.notBackfilledCachedUntil = 0;
  }
}

/**
 * Per-day sales summary stored at `dailyStats/{YYYY-MM-DD}`.
 * The order trigger keeps it current with increments; the lifetime report
 * sums these instead of reading every order ever placed.
 */
export interface DayStats {
  date: string;
  revenue: number;
  orders: number;
  itemsSold: number;
  channel: { walkIn: ChannelBucket; delivery: ChannelBucket; pickup: ChannelBucket; others: ChannelBucket };
  entryType: { kiosk: ChannelBucket; staff: ChannelBucket };
  paymentMethod: { cash: ChannelBucket; gcash: ChannelBucket };
  items: { [key: string]: { name: string; variant: string; qty: number; revenue: number } };
}

/** Where one countable order lands in its day's summary. */
export interface Contribution {
  date: string;
  amount: number;
  itemsSold: number;
  channel: keyof DayStats['channel'];
  entryType: keyof DayStats['entryType'];
  paymentMethod: keyof DayStats['paymentMethod'];
  items: DayStats['items'];
}

/**
 * Firestore map keys may not be empty, contain `.` `/` `~` `*` `[` `]`, or
 * match `__.*__`. Item names are staff free text, so a dotted custom name
 * is swapped to the division slash rather than failing the stats write.
 * Built-in names carry none of these characters, so their keys are stable.
 */
/**
 * Collision disambiguation (B3, pure redesign): the sanitisation above is
 * lossy — "Milo.Oreo" and "Milo/Oreo" both become "Milo∕Oreo" — so a LOSSY
 * key is suffixed with a deterministic hash of the ORIGINAL (name, variant).
 * Pure function of (name, variant), no module registry: every instance
 * derives the same key regardless of call order (the first-seen registry
 * this replaced flipped bare vs suffixed keys across instances). Lossless
 * keys — every built-in and all pre-existing behaviour — are unchanged, so
 * historical stored stats docs keep reading under the same keys.
 */
function collisionHash(name: string, variant: string): string {
  let h = 0x811c9dc5;
  const s = `${name}\u0000${variant}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, '0');
}

export const statsItemKey = (name: string, variant: string): string => {
  const raw = itemKey(name, variant);
  let key = raw.replace(/[./~*[\]]/g, '∕');
  if (!key || /^__.*__$/.test(key)) key = key.replace(/_/g, '∕');
  if (!key) return 'Unknown';
  return key === raw ? key : `${key}∕${collisionHash(name, variant)}`;
};

const bucket = (): ChannelBucket => ({ revenue: 0, count: 0 });

export function emptyDay(date: string): DayStats {
  return {
    date,
    revenue: 0,
    orders: 0,
    itemsSold: 0,
    channel: { walkIn: bucket(), delivery: bucket(), pickup: bucket(), others: bucket() },
    entryType: { kiosk: bucket(), staff: bucket() },
    paymentMethod: { cash: bucket(), gcash: bucket() },
    items: {},
  };
}

const VALID_DATE_LABEL = /^\d{4}-\d{2}-\d{2}$/;

/** Returns true only for real calendar YYYY-MM-DD dates (rejects e.g. 2026-02-31). */
function isValidCalendarDateLabel(raw: string): boolean {
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

/** Normalizes a Firestore-safe YYYY-MM-DD date label; malformed or impossible values fall back to 'unknown'. */
export function safeDateLabel(raw: unknown): string {
  return typeof raw === 'string' && VALID_DATE_LABEL.test(raw) && isValidCalendarDateLabel(raw) ? raw : 'unknown';
}

/**
 * Derives the PHT day for an order that carries no (or a malformed) dateLabel.
 * Without this, those orders land in the `unknown` bucket, which every ranged
 * lifetime report excludes while All Time includes it.
 */
function dateLabelFromTimestamp(raw: unknown): string {
  let at: Date | null = null;
  if (raw && typeof (raw as { toDate?: unknown }).toDate === 'function') {
    at = (raw as { toDate: () => Date }).toDate();
  } else if (raw instanceof Date) {
    at = raw;
  } else if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) at = new Date(ms);
  } else if (typeof raw === 'number' && Number.isFinite(raw)) {
    at = new Date(raw);
  }
  if (!at || !Number.isFinite(at.getTime())) return 'unknown';
  return phtDateLabel(at);
}

function getOrCreateItemSlot(
  items: DayStats['items'],
  key: string,
  name: string,
  variant: string,
): DayStats['items'][string] {
  if (Object.prototype.hasOwnProperty.call(items, key)) {
    return items[key];
  }
  const slot = { name, variant, qty: 0, revenue: 0 };
  Object.defineProperty(items, key, { value: slot, enumerable: true, writable: true, configurable: true });
  return slot;
}

/**
 * The PHT day an order belongs to: its stored `dateLabel` when valid, else
 * the day derived from `timestamp`. Single source of truth shared by the
 * contribution counter, the pre-backfill date scan, and the backfill.
 */
export function orderDateLabel(data: Record<string, any> | undefined): string {
  if (!data) return 'unknown';
  const raw = safeDateLabel(data.dateLabel);
  return raw === 'unknown' ? dateLabelFromTimestamp(data.timestamp) : raw;
}

/** Same counting rules the lifetime report has always used. */
export function contributionOf(data: Record<string, any> | undefined): Contribution | null {
  if (!data || !isCountableOrder(data)) return null;
  const items: Contribution['items'] = {};
  let itemsSold = 0;
  const rawItems = Array.isArray(data.items) ? data.items : [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' && item.name.length > 0 ? item.name : 'Unknown';
    const variant = typeof item.variant === 'string' ? item.variant : '';
    const rawQty = finiteNumber(item.quantity || item.qty);
    const qty = rawQty > 0 ? rawQty : 1;
    itemsSold += qty;
    const key = statsItemKey(name, variant);
    const slot = getOrCreateItemSlot(items, key, name, variant);
    slot.qty += qty;
    slot.revenue += finiteNumber(item.price) * qty;
  }
  const type = data.type || 'Pickup';
  return {
    date: orderDateLabel(data),
    amount: finiteNumber(data.totalAmount),
    itemsSold,
    channel: type === 'Walk-In' ? 'walkIn' : type === 'Delivery' ? 'delivery' : type === 'Others' ? 'others' : 'pickup',
    entryType: data.entryType === 'Staff' ? 'staff' : 'kiosk',
    paymentMethod: String(data.paymentMethod || 'Cash').toLowerCase() === 'gcash' ? 'gcash' : 'cash',
    items,
  };
}

/** Adds (sign = 1) or removes (sign = -1) one order from an in-memory day. */
export function applyToDay(day: DayStats, c: Contribution, sign: 1 | -1): void {
  day.revenue += sign * c.amount;
  day.orders += sign;
  day.itemsSold += sign * c.itemsSold;
  for (const b of [day.channel[c.channel], day.entryType[c.entryType], day.paymentMethod[c.paymentMethod]]) {
    b.revenue += sign * c.amount;
    b.count += sign;
  }
  for (const [key, it] of Object.entries(c.items)) {
    const slot = getOrCreateItemSlot(day.items, key, it.name, it.variant);
    slot.qty += sign * it.qty;
    slot.revenue += sign * it.revenue;
  }
}

/** Recomputes day summaries from order documents (legacy path + backfill). */
export function daysFromOrders(orders: Iterable<Record<string, any>>): Map<string, DayStats> {
  const days = new Map<string, DayStats>();
  for (const data of orders) {
    const c = contributionOf(data);
    if (!c) continue;
    let day = days.get(c.date);
    if (!day) days.set(c.date, (day = emptyDay(c.date)));
    applyToDay(day, c, 1);
  }
  return days;
}

/** Canonical contribution key: item keys sorted so a write that only reorders items/map keys compares equal and costs no increment writes. */
const contributionKey = (c: Contribution | null): string => {
  if (!c) return '';
  const items = Object.keys(c.items).sort().map((k) => {
    const it = c.items[k];
    return `${k}:${it.name}|${it.variant}|${it.qty}|${it.revenue}`;
  });
  return [c.date, c.amount, c.itemsSold, c.channel, c.entryType, c.paymentMethod, ...items].join('\n');
};

const sameContribution = (a: Contribution | null, b: Contribution | null) =>
  contributionKey(a) === contributionKey(b);

/**
 * Per-day changes that move the summaries from an order's `before` state to
 * its `after` state. Empty when nothing countable changed (Pending →
 * Preparing, telegramSent, ...), so most order writes touch no stats.
 */
export function dayDeltas(
  before: Record<string, any> | undefined,
  after: Record<string, any> | undefined
): Map<string, DayStats> {
  const deltas = new Map<string, DayStats>();
  const b = contributionOf(before);
  const a = contributionOf(after);
  if (sameContribution(a, b)) return deltas;
  for (const [c, sign] of [[b, -1], [a, 1]] as const) {
    if (!c) continue;
    let day = deltas.get(c.date);
    if (!day) deltas.set(c.date, (day = emptyDay(c.date)));
    applyToDay(day, c, sign);
  }
  return deltas;
}

/** Firestore merge-set payload that adds a delta day to `dailyStats/{date}`. */
const safeObject = <T>(entries: Iterable<readonly [string, T]>): Record<string, T> => {
  const out: Record<string, T> = Object.create(null);
  for (const [key, value] of entries) {
    const safeValue = value && typeof value === 'object' && !Array.isArray(value)
      ? Object.assign(Object.create(null), value)
      : value;
    Object.defineProperty(out, key, { value: safeValue, enumerable: true, writable: true, configurable: true });
  }
  return out;
};

export function incrementPayload(d: DayStats): Record<string, any> {
  const inc = (n: number) => FieldValue.increment(n);
  const incGroup = (g: Record<string, ChannelBucket>) =>
    safeObject(
      Object.entries(g)
        .filter(([, x]) => x.revenue !== 0 || x.count !== 0)
        .map(([k, x]) => [k, { revenue: inc(x.revenue), count: inc(x.count) }])
    );
  const items = safeObject(
    Object.entries(d.items)
      .filter(([, it]) => it.qty !== 0 || it.revenue !== 0)
      .map(([k, it]) => [k, { name: it.name, variant: it.variant, qty: inc(it.qty), revenue: inc(it.revenue) }])
  );
  return {
    date: d.date,
    revenue: inc(d.revenue),
    orders: inc(d.orders),
    itemsSold: inc(d.itemsSold),
    channel: incGroup(d.channel),
    entryType: incGroup(d.entryType),
    paymentMethod: incGroup(d.paymentMethod),
    items,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const readBucket = (v: any): ChannelBucket => ({ revenue: num(v?.revenue), count: num(v?.count) });

/** Normalises a stored `dailyStats` document (missing fields read as 0). */
export function dayFromDoc(id: string, d: Record<string, any>): DayStats {
  const day = emptyDay(typeof d.date === 'string' ? d.date : id);
  day.revenue = num(d.revenue);
  day.orders = num(d.orders);
  day.itemsSold = num(d.itemsSold);
  for (const k of ['walkIn', 'delivery', 'pickup', 'others'] as const) day.channel[k] = readBucket(d.channel?.[k]);
  for (const k of ['kiosk', 'staff'] as const) day.entryType[k] = readBucket(d.entryType?.[k]);
  for (const k of ['cash', 'gcash'] as const) day.paymentMethod[k] = readBucket(d.paymentMethod?.[k]);
  if (d.items && typeof d.items === 'object' && !Array.isArray(d.items)) {
    for (const [k, it] of Object.entries<any>(d.items)) {
      Object.defineProperty(day.items, k, {
        value: {
          name: String(it?.name ?? k),
          variant: String(it?.variant ?? ''),
          qty: num(it?.qty),
          revenue: num(it?.revenue),
        },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return day;
}

/** The getSalesAnalytics response body for a single day, built from its dailyStats summary. */
export function salesAnalyticsFromDay(dateLabel: string, day: DayStats) {
  const itemCounts: Record<string, number> = Object.create(null);
  for (const it of Object.values(day.items)) {
    if (it.qty <= 0) continue;
    const key = itemKey(it.name || 'Unknown', it.variant);
    itemCounts[key] = (itemCounts[key] || 0) + it.qty;
  }
  const topItems = Object.entries(itemCounts)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  return {
    success: true,
    dateLabel,
    totalRevenue: day.revenue,
    totalItemsSold: day.itemsSold,
    orderCount: day.orders,
    averageOrderValue: day.orders > 0 ? Math.round(day.revenue / day.orders) : 0,
    breakdown: {
      walkIn: day.channel.walkIn,
      delivery: day.channel.delivery,
      pickup: day.channel.pickup,
      others: day.channel.others,
    },
    topItems,
  };
}

/** The getLifetimeSalesReport response body, built from day summaries. */
export function lifetimeReportFromDays(
  days: Iterable<DayStats>,
  dateRange: { start: string; end: string; isAllTime: boolean }
) {
  let totalRevenue = 0;
  let orderCount = 0;
  let totalItemsSold = 0;
  const total = emptyDay('');
  const dailySeries: { date: string; revenue: number; orders: number }[] = [];

  for (const day of days) {
    if (day.orders <= 0) continue;
    totalRevenue += day.revenue;
    orderCount += day.orders;
    totalItemsSold += day.itemsSold;
    dailySeries.push({ date: day.date, revenue: day.revenue, orders: day.orders });
    for (const g of ['channel', 'entryType', 'paymentMethod'] as const) {
      for (const [k, b] of Object.entries<ChannelBucket>(day[g])) {
        const t = (total[g] as Record<string, ChannelBucket>)[k];
        t.revenue += b.revenue;
        t.count += b.count;
      }
    }
    for (const [k, it] of Object.entries(day.items)) {
      const slot = getOrCreateItemSlot(total.items, k, it.name, it.variant);
      slot.qty += it.qty;
      slot.revenue += it.revenue;
    }
  }

  const topItems = Object.values(total.items)
    .filter((it) => it.qty > 0)
    .sort((a, b) => b.qty - a.qty)
    .slice(0, 20)
    .map((it, index) => ({
      rank: index + 1,
      name: itemKey(it.name, it.variant),
      quantity: it.qty,
      revenue: it.revenue,
    }));

  dailySeries.sort((a, b) => a.date.localeCompare(b.date));

  return {
    success: true,
    dateRange,
    summary: {
      totalRevenue,
      orderCount,
      averageOrderValue: orderCount > 0 ? Math.round(totalRevenue / orderCount) : 0,
      totalItemsSold,
    },
    breakdown: {
      channel: total.channel,
      entryType: total.entryType,
      paymentMethod: total.paymentMethod,
    },
    topItems,
    dailySeries,
  };
}
