// The kitchen display's data rules: the order feed and the board's pure logic.
import { formatPeso } from '../kiosk/format.ts';

export interface KdsItem {
  name?: string;
  variant?: string | null;
  quantity?: number;
  qty?: number;
  price?: number;
}

/** A manual charge staff put on the order (delivery fee, lunch box, packaging). */
export interface KdsFee {
  label?: string;
  amount?: number;
}

/** One order in the getActiveOrders callable's shape (`timestamp` an ISO string). */
export interface KdsOrder {
  id?: string;
  orderNumber?: string;
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  lat?: number | null;
  lng?: number | null;
  type?: string;
  entryType?: string;
  paymentStatus?: string;
  paymentMethod?: string;
  status?: string;
  timestamp?: string;
  /**
   * Board sort/elapsed key: the mirror doc's `ts` — placement time, or the
   * later payment time for a GCash order paid after it was placed. Falls
   * back to `timestamp` (placement) when the server sent no `ts`.
   */
  sortTime?: string;
  items?: KdsItem[];
  total?: number;
  fees?: KdsFee[];
  feesTotal?: number;
  [key: string]: unknown;
}

export const KDS_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const KDS_LIMIT = 200;
/** Live window query fetches one sentinel past {@link KDS_LIMIT} so exactly-limit boards are not false-truncated. */
export const KDS_QUERY_LIMIT = KDS_LIMIT + 1;
/**
 * Statuses the live listener streams while History is off: exactly the
 * server fast path's set (`getActiveOrders`), so the live window is
 * status-filtered instead of "newest 201 in 7 days" — completed/cancelled
 * tickets can no longer evict a still-Pending one from a busy week. Needs
 * the composite `status + ts` index declared in `firestore.indexes.json`
 * (F1); if that index has not landed in production yet, the listener
 * errors `failed-precondition` and the feed's poll fallback covers the
 * board until it does. History on switches the listener to ALL statuses.
 */
export const KDS_ACTIVE_STATUSES = ['Pending', 'Preparing', 'Ready'] as const;

/**
 * Live-window query shape (pure, testable): includeCompleted=false adds the
 * status filter over the 7-day lookback; true (History) drops it so the
 * Done column can stream completed tickets live too.
 */
export function kdsLiveQueryFields(includeCompleted: boolean): {
  statuses: readonly string[] | null;
  lookbackMs: number;
  limit: number;
} {
  return {
    statuses: includeCompleted ? null : KDS_ACTIVE_STATUSES,
    lookbackMs: KDS_LOOKBACK_MS,
    limit: KDS_QUERY_LIMIT,
  };
}
/** Minimum time a tab must be hidden before forcing a healthy live KDS listener to reconnect. */
export const KDS_HIDDEN_RECONNECT_MS = 30_000;

/**
 * Decides whether returning to a visible KDS tab should restart the live
 * Firestore listener. Skips network work while offline or already connecting,
 * reconnects immediately when degraded/cached, and only cycles a healthy live
 * stream after the tab was hidden long enough for a tablet sleep to stall it.
 */
export function shouldReconnectOnVisible(state: {
  isOffline: boolean;
  isLive: boolean;
  fromCache: boolean;
  connecting: boolean;
  hiddenMs: number;
}): boolean {
  if (state.isOffline || state.connecting) return false;
  return !state.isLive || state.fromCache || state.hiddenMs >= KDS_HIDDEN_RECONNECT_MS;
}

/** The time the board sorts and ages an order by: payment time when paid late, else placement. */
export const orderTimeOf = (o: KdsOrder): string => o.sortTime ?? o.timestamp ?? '';

/** Mirror doc → callable-shaped order (`timestamp` as an ISO string). */
export function kdsOrderFromDoc(id: string, data: Record<string, unknown>, tsToDate: (ts: unknown) => Date | null): KdsOrder {
  const { ts, ...rest } = data;
  const out: KdsOrder = { ...rest };
  out.id ??= id;
  const date = tsToDate(ts);
  if (date) out.sortTime = date.toISOString();
  if (typeof out.timestamp !== 'string' && date) {
    out.timestamp = date.toISOString();
  }
  return out;
}

const keyOf = (o: KdsOrder) => String(o.id ?? o.orderNumber);

/** Live orders win by default; set `polledWins` when a manual sync fetched newer data. Newest first. */
export function mergeKdsOrders(live: KdsOrder[], polled: KdsOrder[], polledWins = false): KdsOrder[] {
  const byId = new Map<string, KdsOrder>();
  const first = polledWins ? live : polled;
  const second = polledWins ? polled : live;
  for (const o of first) byId.set(keyOf(o), o);
  for (const o of second) byId.set(keyOf(o), o);
  return [...byId.values()].sort((a, b) => {
    const x = orderTimeOf(b);
    const y = orderTimeOf(a);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/**
 * Decides what a live snapshot does to server-polled orders. Normally the live
 * snapshot supersedes the poll and the poll is dropped. When the live query is
 * truncated at {@link KDS_LIMIT}, still-active orders older than the newest 200
 * docs are missing from the snapshot, so the polled set must survive: the union
 * keeps live data for overlapping ids and polled data only for ids the
 * snapshot could not fit. Without this the next snapshot silently drops a
 * Pending ticket the poll had just found.
 */
export function preservePolledOnTruncatedLive(
  liveOrders: KdsOrder[],
  polled: KdsOrder[],
  truncated: boolean,
  polledFresh: boolean,
): { polled: KdsOrder[]; polledFresh: boolean } {
  if (truncated && polledFresh && polled.length > 0) {
    return { polled: mergeKdsOrders(liveOrders, polled, false), polledFresh: true };
  }
  return { polled: [], polledFresh: false };
}

export const isClosedKdsStatus = (status: unknown): boolean => status === 'Completed' || status === 'Cancelled';

/** One order's signature. Fields are JSON-encoded (BUG-5): raw `|`/`\n`
 *  joins let free-text values (name/phone/address) collide across field
 *  boundaries — e.g. name `A|B` + status `C` vs name `A` + status `B|C` —
 *  and a false signature match suppresses the board rebuild. JSON.stringify
 *  of the field array is unambiguous, and whole-board signatures never need
 *  splitting back apart. */
export function kdsOrderSignature(o: KdsOrder): string {
  const items = (o.items ?? []).map((i) => [
    i.name ?? '',
    i.variant ?? '',
    i.quantity ?? i.qty ?? 1,
    i.price ?? '',
  ]);
  const fees = (o.fees ?? []).map((f) => [f.label ?? '', f.amount ?? 0]);
  return JSON.stringify([
    o.id ?? '',
    o.orderNumber ?? '',
    o.status ?? '',
    o.paymentStatus ?? '',
    o.paymentMethod ?? '',
    o.type ?? '',
    o.entryType ?? '',
    o.lat ?? '',
    o.lng ?? '',
    o.feesTotal ?? '',
    o.customerName ?? '',
    o.customerPhone ?? '',
    o.customerAddress ?? '',
    o.total ?? '',
    o.timestamp ?? '',
    o.sortTime ?? '',
    items,
    fees,
  ]);
}

/** Whole-board signature: per-order signatures joined with '\n'. */
export function kdsSnapshotSignature(orders: readonly KdsOrder[]): string {
  return orders.map((o) => kdsOrderSignature(o)).join('\n');
}

/**
 * True when a live Firestore snapshot only changed metadata (e.g. cache/server
 * sync) and can skip rebuilding cards. Requires the listener to already have
 * been live prior to this snapshot so reconnects always publish fresh state.
 * Also skips stale cached snapshots when a manual sync (`polledFresh`) holds
 * fresher server data.
 */
export function shouldSkipUnchangedLiveSnapshot(
  wasLive: boolean,
  nextSignature: string,
  liveSignature: string,
  polledCount: number,
  fromCache = false,
  polledFresh = false,
): boolean {
  if (fromCache && polledFresh) return true;
  if (!wasLive || nextSignature !== liveSignature) return false;
  return polledCount === 0;
}

/** Browser tab title carrying the live Pending queue count for at-a-glance monitoring. */
export function kdsTabTitle(pendingCount: number, baseTitle = 'Luna Live Operations'): string {
  return pendingCount > 0 ? `(${pendingCount}) ${baseTitle}` : baseTitle;
}

export type TypeFilter = 'ALL' | 'Delivery' | 'Pickup' | 'Walk-In' | 'Others';

export function filterOrders(list: KdsOrder[], typeFilter: TypeFilter, query: string): KdsOrder[] {
  let res = list;
  if (typeFilter !== 'ALL') {
    res = res.filter((o) => {
      const type = (o.type ?? '').toLowerCase();
      if (typeFilter === 'Delivery') return type.includes('delivery');
      if (typeFilter === 'Pickup') return type.includes('pickup');
      if (typeFilter === 'Others') return type.includes('others');
      // Staff-entered orders without a stored type are the legacy walk-ins;
      // a staff Pickup/Delivery order keeps its own chip instead of also
      // appearing under Walk-In.
      return type.includes('walk-in') || (!type && (o.entryType ?? '').toLowerCase().includes('staff'));
    });
  }
  const q = query.trim().toLowerCase();
  if (q) {
    res = res.filter((o) => {
      const items = (o.items ?? []).map((i) => (i.name ?? '').toLowerCase()).join(' ');
      return [o.orderNumber, o.customerName, o.customerPhone, o.customerAddress].some((f) => (f ?? '').toLowerCase().includes(q)) || items.includes(q);
    });
  }
  return res;
}

/** Whole minutes from `ts` to `now`, or null when `ts` does not parse. */
export function minutesSince(ts: string, now: number): number | null {
  const t = Date.parse(ts);
  return Number.isNaN(t) ? null : Math.trunc((now - t) / 60000);
}

export function formatElapsed(ts: string, now: number): string {
  const m = minutesSince(ts, now);
  if (m === null) return '';
  if (m < 1) return 'Just now';
  if (m < 60) return `${m}m ago`;
  return `${Math.trunc(m / 60)}h ${m % 60}m ago`;
}

export function elapsedColor(ts: string, now: number): string {
  const m = minutesSince(ts, now);
  if (m !== null && m >= 15) return '#B3261E';
  if (m !== null && m >= 8) return '#B45309';
  return 'var(--pink-ink)';
}

/** Pending for ten minutes or more. */
export const isDelayed = (o: KdsOrder, now: number): boolean => (o.status ?? 'Pending') === 'Pending' && (minutesSince(orderTimeOf(o), now) ?? 0) >= 10;

export const qtyOf = (i: KdsItem): number => {
  const n = Math.trunc(Number(i.quantity ?? i.qty ?? 1));
  // A malformed or hand-edited quantity must never render as NaNx/0x on the
  // board; placeOrder only ever stores 1-99, so anything else is corrupt data.
  return Number.isFinite(n) && n > 0 ? n : 1;
};

/** The order's stored total, as a number the board can do arithmetic on. */
export const totalOf = (o: KdsOrder): number => {
  const n = Number(o.total ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** Manual fees on the order, cleaned for display: no blank labels, no zero amounts. */
export function feesOf(o: KdsOrder): { label: string; amount: number }[] {
  if (!Array.isArray(o.fees)) return [];
  const fees: { label: string; amount: number }[] = [];
  for (const fee of o.fees) {
    const label = String(fee?.label ?? '').trim();
    const amount = Math.trunc(Number(fee?.amount ?? 0));
    if (label && Number.isFinite(amount) && amount > 0) fees.push({ label, amount });
  }
  return fees;
}

export const feesTotalOf = (o: KdsOrder): number => feesOf(o).reduce((sum, fee) => sum + fee.amount, 0);

/** What the food costs, before the fees staff added on top. */
export const itemsTotalOf = (o: KdsOrder): number => Math.max(0, totalOf(o) - feesTotalOf(o));

/** Dart's toString for a JSON number: 263 → "263", 2.5 → "2.5". Coerces like qtyOf/totalOf so a string "NaN" total never paints ₱NaN. */
export const numText = (v: unknown): string => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? String(n) : '0';
};

/**
 * Whole-peso display with thousands grouping — the same formatting the
 * kiosk's peso() applies everywhere a ₱ amount is painted. KDS amounts flow
 * through here too (fees, COLLECT pill, slip total) so a ₱20,000 charge
 * never reads as ₱20000 against DESIGN.md's one-price-column rule.
 * Non-finite input coerces to ₱0 via numText's guard.
 */
export const pesoText = (v: unknown): string => formatPeso(Number(numText(v)));

export const mapsDirectionsUrl = (lat: number, lng: number): string =>
  `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;

/** The rider dispatch note `_copyRiderDispatchNote` puts on the clipboard. */
export function dispatchNote(o: KdsOrder): string {
  const num = o.orderNumber ?? o.id;
  const phone = (o.customerPhone ?? '').trim();
  const addr = (o.customerAddress ?? '').trim();
  const total = pesoText(totalOf(o));
  const method = o.paymentMethod ?? 'Cash';
  const paid = (o.paymentStatus ?? '').toUpperCase() === 'PAID';
  const items = (o.items ?? []).map((i) => `  • ${qtyOf(i)}x ${i.name}${i.variant ? ` (${i.variant})` : ''}`).join('\n');
  const fees = feesOf(o);
  const feeLines = fees.map((f) => `➕ ${f.label}: ${pesoText(f.amount)}`);
  const maps = o.lat != null && o.lng != null ? mapsDirectionsUrl(o.lat, o.lng) : '';
  // A delivery fee staff already priced replaces the rider-confirms line.
  const riderConfirms = !fees.some((f) => f.label.toLowerCase().includes('delivery'));
  return [
    `🛵 *LUNA BITES & DELIGHTS — #${num}*`,
    `👤 Customer: ${o.customerName ?? 'Customer'}`,
    ...(phone ? [`📞 Phone: ${phone}`] : []),
    ...(addr ? [`📍 Address: ${addr}`] : []),
    ...(maps ? [`🗺 Navigation: ${maps}`] : []),
    '',
    '🛒 *Items:*',
    items,
    '',
    ...(feeLines.length ? ['💵 *Fees:*', ...feeLines, ''] : []),
    `💰 ${fees.length ? 'Total' : 'Food Total'}: ${total} (${paid ? `PAID (${method})` : `COLLECT ${total}`})`,
    ...(riderConfirms ? ['🚚 Delivery fee: Confirmed by rider upon delivery'] : []),
  ].join('\n');
}
