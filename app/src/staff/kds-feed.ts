// Deep KDS feed state machine: owns the live-listener -> cache-fallback ->
// polling -> reconnect -> lookback-refresh ladder behind explicit commands
// and injectable clock, cache, callable, and listener adapters.
import { peekCache, writeCache } from './cache.ts';
import { staffCall, type StaffCaller } from './call.ts';
import {
  KDS_LIMIT,
  isClosedKdsStatus,
  kdsOrderSignature,
  kdsSnapshotSignature,
  mergeKdsOrders,
  preservePolledOnTruncatedLive,
  shouldReconnectOnVisible,
  shouldSkipUnchangedLiveSnapshot,
  type KdsOrder,
} from './kds-data.ts';
import { isAuthCode } from './session.ts';

export const KDS_POLL_MS = 20_000;
/** Cap for adaptive poll backoff while the live listener is down. */
export const KDS_POLL_MAX_MS = 120_000;
export const KDS_RECONNECT_MS = 60_000;
export const KDS_INITIAL_FALLBACK_MS = 4_000;
export const KDS_CACHE_FALLBACK_MS = 8_000;
export const KDS_LOOKBACK_REFRESH_MS = 6 * 60 * 60 * 1000;
/**
 * Revocation heartbeat: a complete live window engages no poll, so no
 * staff callable ever runs the server revocation check (requireStaffAsync)
 * and a revoked/demoted staffer's stale role claim keeps the `kds_orders`
 * listener authorized by `firestore.rules` until the ID token expires
 * (~1h). The heartbeat calls `getActiveOrders` with `limit: 1,
 * summaryOnly: true` every minute while in complete-live mode, bounding
 * that exposure to ~60s. The server short-circuits that exact shape to an
 * empty success after the revocation check (zero Firestore reads — a
 * limit:1 scan could otherwise read up to the scan budget off the fast
 * path). The durable fix (a revocation doc the rules can read) is
 * owner-gated behind a coordinated rules deploy — see
 * docs/DEPLOYMENT_STATE.md §8 A5.
 */
export const KDS_REVOCATION_HEARTBEAT_MS = 60_000;
const CACHE_WRITE_THROTTLE_MS = 2_000;

export type KdsFeedMode = 'connecting' | 'live' | 'cached' | 'polling' | 'offline' | 'halted';

export interface KdsFeedSnapshot {
  mode: KdsFeedMode;
  orders: KdsOrder[];
  allOrders: KdsOrder[];
  isLive: boolean;
  fromCache: boolean;
  isOffline: boolean;
  connecting: boolean;
  loading: boolean;
  authHalted: boolean;
  error: string | null;
  truncated: boolean;
  scanned: number;
  /** Current adaptive poll interval (20s base, backs off to 120s on repeated failures). */
  pollMs: number;
  /** Increments only when `orders` changes so the board avoids redundant DOM rebuilds. */
  ordersVersion: number;
  /** Per-order slices of the board signature, keyed by order id. */
  cardSignatures: Map<string, string>;
}

export interface KdsLiveEvent {
  orders: KdsOrder[];
  fromCache: boolean;
  docCount: number;
  hasDocChanges?: boolean;
}

export interface KdsFeedClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (id: ReturnType<typeof setInterval>) => void;
}

export interface KdsFeedCache {
  peek: () => KdsOrder[] | null;
  write: (orders: KdsOrder[]) => void;
}

export interface KdsFeedDeps {
  isSignedIn: () => boolean;
  listen: (
    onEvent: (ev: KdsLiveEvent) => void,
    onError: (err: { code?: unknown }) => void,
  ) => Promise<() => void>;
  call?: StaffCaller;
  clock?: KdsFeedClock;
  cache?: KdsFeedCache;
  initialOffline?: boolean;
  initialHidden?: boolean;
  onHalt?: () => void;
}

export interface KdsFeed {
  open(): Promise<void>;
  sync(opts?: { silent?: boolean; force?: boolean }): Promise<void>;
  retry(): void;
  setShowCompleted(next: boolean): void;
  setHidden(hidden: boolean): void;
  setOffline(offline: boolean): void;
  haltAuth(message: string): void;
  getSnapshot(): KdsFeedSnapshot;
  subscribe(listener: (snap: KdsFeedSnapshot) => void): () => void;
  dispose(): void;
}

const defaultClock: KdsFeedClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => (typeof window !== 'undefined' ? window.setTimeout(fn, ms) : globalThis.setTimeout(fn, ms)) as ReturnType<typeof setTimeout>,
  clearTimeout: (id) => (typeof window !== 'undefined' ? window.clearTimeout(id as unknown as number) : globalThis.clearTimeout(id)),
  setInterval: (fn, ms) => (typeof window !== 'undefined' ? window.setInterval(fn, ms) : globalThis.setInterval(fn, ms)) as ReturnType<typeof setInterval>,
  clearInterval: (id) => (typeof window !== 'undefined' ? window.clearInterval(id as unknown as number) : globalThis.clearInterval(id)),
};

const defaultCache: KdsFeedCache = {
  // The board's own lookback is 7 days; a cached board may paint for up to 6h
  // (the feed replaces it live/polling right after), never older.
  peek: () => peekCache<KdsOrder[]>('kds-board', 6 * 60 * 60 * 1000),
  write: (orders) => writeCache('kds-board', orders),
};

function computeMode(state: {
  authHalted: boolean;
  isOffline: boolean;
  isLive: boolean;
  fromCache: boolean;
  connecting: boolean;
}): KdsFeedMode {
  if (state.authHalted) return 'halted';
  if (state.isOffline) return 'offline';
  if (state.isLive && state.fromCache) return 'cached';
  if (state.isLive) return 'live';
  if (state.connecting) return 'connecting';
  return 'polling';
}

export function createKdsFeed(deps: KdsFeedDeps): KdsFeed {
  const clock = deps.clock ?? defaultClock;
  const cache = deps.cache ?? defaultCache;
  const call = deps.call ?? staffCall;

  let polled: KdsOrder[] = [];
  let polledFresh = false;
  let live: KdsOrder[] | null = null;
  let allOrders: KdsOrder[] = [];
  let orders: KdsOrder[] = [];
  let showCompleted = false;
  let isLive = false;
  let fromCache = false;
  let isOffline = deps.initialOffline ?? false;
  let hidden = deps.initialHidden ?? false;
  let hiddenAt = hidden ? clock.now() : 0;
  let connecting = false;
  let loading = false;
  let authHalted = false;
  let error: string | null = null;
  let truncated = false;
  /** Truncation of the live-listener window only; `truncated` also counts (OR) a truncated poll scan. */
  let liveTruncated = false;
  let scanned = 0;
  let ordersVersion = 0;
  /** Signature of the last published `orders` projection; null until the first publish. */
  let publishedOrdersSignature: string | null = null;
  /** Per-order slices of the board signature from the last publish(). */
  let cardSignatures = new Map<string, string>();

  let disposed = false;
  let fetchInFlight = false;
  /** A listen() start is still awaiting registration; concurrent starts coalesce onto it. */
  let listenerStarting = false;
  /** Monotonic start sequence: a start abandoned by timeout/offline/reset must not clobber a newer one when it settles late. */
  let listenSeq = 0;
  /** Sequence of the installed live listener, tracked apart from in-flight starts so abandoning a start never deafens the active listener. */
  let activeListenSeq = 0;
  let fetchSeq = 0;
  let liveSignature = '';
  let lastCacheWriteAt: number | null = null;

  let unsub: (() => void) | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  /** Complete-live revocation heartbeat timer (see KDS_REVOCATION_HEARTBEAT_MS). */
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTimer: ReturnType<typeof setInterval> | null = null;
  let initialFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let cacheFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let lookbackTimer: ReturnType<typeof setInterval> | null = null;
  /** Consecutive failed polls; backs the poll interval off 20s → 40s → 80s → 120s (reset on success). */
  let pollFailures = 0;
  /** Current adaptive poll interval, surfaced via snapshot for the board label. */
  let pollIntervalMs = KDS_POLL_MS;

  const listeners = new Set<(snap: KdsFeedSnapshot) => void>();

  function getSnapshot(): KdsFeedSnapshot {
    return {
      mode: computeMode({ authHalted, isOffline, isLive, fromCache, connecting }),
      orders,
      allOrders,
      isLive,
      fromCache,
      isOffline,
      connecting,
      loading,
      authHalted,
      error,
      truncated,
      scanned,
      pollMs: pollIntervalMs,
      ordersVersion,
      cardSignatures,
    };
  }

  function emit() {
    if (disposed) return;
    const snap = getSnapshot();
    for (const fn of listeners) fn(snap);
  }

  function clearInitialFallback() {
    if (initialFallbackTimer !== null) {
      clock.clearTimeout(initialFallbackTimer);
      initialFallbackTimer = null;
    }
  }

  function clearCacheFallback() {
    if (cacheFallbackTimer !== null) {
      clock.clearTimeout(cacheFallbackTimer);
      cacheFallbackTimer = null;
    }
  }

  function clearPollAndReconnect() {
    if (pollTimer !== null) {
      clock.clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (reconnectTimer !== null) {
      clock.clearInterval(reconnectTimer);
      reconnectTimer = null;
    }
    // Deliberately NOT clearHeartbeatTimer here (D1): every complete-live
    // snapshot runs this clear-then-arm pair, so clearing the heartbeat
    // would reset its 60s deadline on every busytask snapshot and starve
    // it on a busy board (the listener also surfaces metadata-only
    // snapshots). armHeartbeat no-ops while a timer is pending, preserving
    // the original deadline; halt/dispose cancel via stopTimersAndListener.
  }

  function clearPollTimer() {
    if (pollTimer !== null) {
      clock.clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function clearHeartbeatTimer() {
    if (heartbeatTimer !== null) {
      clock.clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  /** True in complete-live mode: listener healthy, never served from cache, window not truncated. */
  function isCompleteLive(): boolean {
    return !disposed && !authHalted && isLive && !fromCache && !truncated;
  }

  /**
   * Arms the revocation heartbeat while in complete-live mode, where no
   * poll runs. A `limit: 1, summaryOnly` getActiveOrders call forces the
   * server-side revocation check: a revoked token rejects `auth`, which
   * halts the feed (tearing down the listener and its rules-authorized
   * stream) instead of lingering until token expiry. The response body is
   * discarded — the live listener owns the board — so a successful
   * heartbeat never publishes.
   */
  function armHeartbeat() {
    if (heartbeatTimer !== null || !isCompleteLive()) return;
    heartbeatTimer = clock.setTimeout(() => {
      heartbeatTimer = null;
      if (!isCompleteLive() || hidden || isOffline || !deps.isSignedIn()) {
        // Paused (hidden/offline/signed out): the next complete-live event
        // re-arms — a returning tab (setHidden), reconnect (setOffline),
        // or the next fresh snapshot's armHeartbeat call.
        return;
      }
      void runHeartbeat();
    }, KDS_REVOCATION_HEARTBEAT_MS);
  }

  async function runHeartbeat(): Promise<void> {
    const res = await call(
      'getActiveOrders',
      { includeCompleted: showCompleted, limit: 1, summaryOnly: true },
      {
        logoutOnAuth: false,
        timeoutSecs: 150,
        prefix: 'Could not load live orders',
        offline: 'Connection error while loading live orders. Tap RETRY to sync.',
      },
    );
    if (disposed || authHalted) return;
    if (!res.ok) {
      if (res.kind === 'auth') {
        haltAuth(`Staff session expired or unauthorized (${res.code}). Please sign in again.`);
      }
      // Transient/offline failures only re-arm: the heartbeat is a bound,
      // not a board sync, so errors never touch the painted orders.
      armHeartbeat();
      return;
    }
    armHeartbeat();
  }

  /** Adaptive poll interval: 20s base, doubling per consecutive failure to a 120s cap. */
  function nextPollDelay(): number {
    // A *truncated* (but successful) scan also backs off one step: on a busy
    // shop the live window stays truncated all shift, and re-scanning up to
    // ~2,000 docs every 20s/tablet forever is the dominant read cost. New
    // orders still arrive via the live listener instantly; the poll only
    // reconciles windows the listener cannot see, so a slower cadence there
    // costs little. Failures continue the same ladder.
    const failures = pollFailures + (truncated ? 1 : 0);
    if (failures <= 0) return KDS_POLL_MS;
    return Math.min(KDS_POLL_MAX_MS, KDS_POLL_MS * 2 ** failures);
  }

  /**
   * (Re)schedules the next poll at the adaptive interval. Polling is engaged
   * when the live listener is down, serving cache, or truncated (a truncated
   * live window must keep polling to reconcile orders it cannot see); a
   * complete live window needs no poll at all.
   */
  function pollingEngaged(): boolean {
    return !disposed && !authHalted && (!isLive || fromCache || truncated);
  }

  function scheduleNextPoll() {
    clearPollTimer();
    // Polling and the heartbeat cover disjoint modes; never arm both.
    if (pollingEngaged()) clearHeartbeatTimer();
    if (!pollingEngaged()) return;
    pollIntervalMs = nextPollDelay();
    pollTimer = clock.setTimeout(() => {
      pollTimer = null;
      // A hidden tab must not kill the poll chain: this timer is the only
      // scheduling point, so dropping it here strands truncated-live mode
      // (and the cache-fallback path) with no further polls until some
      // unrelated event happens to reschedule. Keep the chain alive; the
      // sync itself stays gated on visibility/offline/sign-in below.
      if (hidden) {
        scheduleNextPoll();
        return;
      }
      if (!isOffline && deps.isSignedIn()) void sync({ silent: true });
    }, pollIntervalMs);
  }

  function stopTimersAndListener() {
    listenSeq++;
    activeListenSeq = 0;
    listenerStarting = false;
    unsub?.();
    unsub = null;
    clearInitialFallback();
    clearCacheFallback();
    clearPollAndReconnect();
    clearHeartbeatTimer();
    if (lookbackTimer !== null) {
      clock.clearInterval(lookbackTimer);
      lookbackTimer = null;
    }
  }

  function publish() {
    allOrders = mergeKdsOrders(live ?? [], polled, polledFresh);
    orders = showCompleted ? allOrders : allOrders.filter((o) => !isClosedKdsStatus(o.status));
    // Bump ordersVersion only when the projected board actually changes:
    // every 20s poll used to rebuild the whole board (bar, banner, columns)
    // even when the server returned the same orders. The signature covers
    // every field a card paints (plus the showCompleted projection itself,
    // so toggling History always re-renders); elapsed/age text is handled
    // by the board's own 30s ticker, not by this version. `emit()` below
    // still runs every publish, so mode/loading changes always propagate.
    // Compute each order's signature once and reuse it for both the board
    // signature and the per-card cache keys (the old code stringified every
    // order twice on every publish).
    const orderSignatures = orders.map((o) => kdsOrderSignature(o));
    const nextSignature = `${showCompleted ? 'with-completed' : 'active-only'}|${orderSignatures.join('\n')}`;
    if (nextSignature !== publishedOrdersSignature) {
      publishedOrdersSignature = nextSignature;
      ordersVersion++;
    }
    // Per-card signatures keyed by order id, kept for kdsCardCacheKey so
    // renderBoard does not rebuild each card's signature from scratch.
    cardSignatures = new Map<string, string>();
    for (let i = 0; i < orders.length; i += 1) {
      const id = String(orders[i]!.id ?? '');
      if (id) cardSignatures.set(id, orderSignatures[i]!);
    }
    const now = clock.now();
    if (lastCacheWriteAt === null || now - lastCacheWriteAt >= CACHE_WRITE_THROTTLE_MS) {
      // An empty board here usually means the live window is still filling
      // or the poll raced a truncation; overwriting the last-good cached
      // board would erase the offline paint `open()` relies on. Only a
      // board already known empty (no cache to protect) may write empty.
      const cachedBoard = orders.length === 0 ? cache.peek() : null;
      if (!cachedBoard?.length) {
        cache.write(orders);
        lastCacheWriteAt = now;
      }
    }
    loading = false;
    emit();
  }

  function ensureFallbackTimers() {
    if (pollTimer === null) scheduleNextPoll();
    if (reconnectTimer === null) {
      reconnectTimer = clock.setInterval(() => {
        if (!disposed && !isOffline && (!isLive || fromCache) && !connecting && deps.isSignedIn()) {
          void startLiveListener();
        }
      }, KDS_RECONNECT_MS);
    }
  }

  function haltAuth(message: string) {
    authHalted = true;
    fetchSeq++;
    fetchInFlight = false;
    stopTimersAndListener();
    connecting = false;
    isLive = false;
    loading = false;
    error = message;
    deps.onHalt?.();
    emit();
  }

  function fallBackToPolling() {
    listenSeq++;
    activeListenSeq = 0;
    listenerStarting = false;
    unsub?.();
    unsub = null;
    liveSignature = '';
    live = null;
    liveTruncated = false;
    polledFresh = false;
    clearInitialFallback();
    clearCacheFallback();
    connecting = false;
    isLive = false;
    if (disposed || authHalted) return;
    emit();
    if (!polled.length) void sync({ silent: true });
    ensureFallbackTimers();
  }

  async function sync(opts: { silent?: boolean; force?: boolean } = {}): Promise<void> {
    const silent = opts.silent ?? false;
    const force = opts.force ?? false;
    if (disposed || authHalted || !deps.isSignedIn()) return;
    if (silent && !force && fetchInFlight) return;
    const seq = ++fetchSeq;
    fetchInFlight = true;
    if (!silent) loading = true;
    error = null;
    emit();
    try {
      const res = await call<{
        success?: boolean;
        orders?: KdsOrder[];
        message?: string;
        truncated?: boolean;
        scanned?: number;
      }>(
        'getActiveOrders',
        { includeCompleted: showCompleted },
        {
          logoutOnAuth: false,
          // 150s: the server scan behind this poll can read up to 2,000 docs
          // on a cold instance; a shorter client deadline would abandon
          // it. Mirrors the reports screens' headroom and the 120s
          // server timeout (client outlives server).
          timeoutSecs: 150,
          prefix: 'Could not load live orders',
          offline: 'Connection error while loading live orders. Tap RETRY to sync.',
        },
      );
      if (disposed) return;
      if (seq !== fetchSeq) {
        // Superseded by a newer fetch/live event: keep the poll chain alive
        // when polling is engaged instead of silently dropping it.
        scheduleNextPoll();
        return;
      }
      if (!res.ok) {
        if (res.kind === 'auth') {
          haltAuth(`Staff session expired or unauthorized (${res.code}). Please sign in again.`);
          return;
        }
        // Consecutive failures back the poll interval off (20s → 120s cap)
        // instead of re-scanning up to 2,000 docs every 20s per tablet
        // during an outage. Schedule before emitting so the board label
        // shows the new interval immediately.
        pollFailures += 1;
        error = res.message;
        loading = false;
        scheduleNextPoll();
        emit();
        return;
      }
      const data = res.data;
      if (data.success === true) {
        pollFailures = 0;
        polled = data.orders ?? [];
        polledFresh = true;
        if (!isLive || fromCache) {
          live = null;
          liveSignature = '';
        }
        // The banner/guard describe the live window even when this poll's own
        // scan was complete; a poll must not forget live truncation every 20s.
        truncated = liveTruncated || data.truncated === true;
        scanned = typeof data.scanned === 'number' && Number.isFinite(data.scanned) ? data.scanned : 0;
        scheduleNextPoll();
        publish();
      } else {
        pollFailures += 1;
        error = data.message ?? 'Failed to load active orders.';
        loading = false;
        scheduleNextPoll();
        emit();
      }
    } finally {
      if (seq === fetchSeq) fetchInFlight = false;
    }
  }

  async function startLiveListener(silent = false): Promise<void> {
    // Silent starts deliberately skip `connecting` (they must not flash a
    // connecting state over a healthy board), so coalesce them on their own
    // flag: the reconnect/lookback timers must not stack a second listen()
    // while a silent one is still registering.
    if (disposed || authHalted || connecting || listenerStarting) return;
    const seq = ++listenSeq;
    listenerStarting = true;
    if (!silent) {
      connecting = true;
      emit();
    }
    clearInitialFallback();
    initialFallbackTimer = clock.setTimeout(() => {
      initialFallbackTimer = null;
      // This start is declared failed after the fallback window; unblock the
      // next attempt even if its listen() promise is still hanging, and bump
      // the sequence so that late settle/reject is ignored entirely. Applies
      // even when an older listener is live (it stays current via
      // activeListenSeq), or the latch would strand every later reconnect.
      if (seq === listenSeq && listenerStarting) {
        listenerStarting = false;
        listenSeq++;
      }
      if (disposed || authHalted || (isLive && !fromCache)) return;
      clearCacheFallback();
      connecting = false;
      live = null;
      liveSignature = '';
      emit();
      if (!polled.length && deps.isSignedIn()) void sync({ silent: true });
      ensureFallbackTimers();
    }, KDS_INITIAL_FALLBACK_MS);

    try {
      const nextUnsub = await deps.listen(
        (ev) => {
          const isCurrent = seq === activeListenSeq || (listenerStarting && seq === listenSeq);
          if (disposed || authHalted || !isCurrent) return;
          connecting = false;
          const wasLive = isLive;
          isLive = true;
          fromCache = ev.fromCache;
          if (!fromCache) {
            clearInitialFallback();
            clearCacheFallback();
            fetchSeq++;
            fetchInFlight = false;
            error = null;
            truncated = ev.docCount > KDS_LIMIT;
            liveTruncated = truncated;
            scanned = ev.docCount;
            // A truncated live window can miss active orders the server poll can
            // see, and preserved polled orders would otherwise never be replaced
            // while live (a completed ticket would linger as Pending). Keep the
            // 20s poll reconciling `polled` from getActiveOrders; a complete
            // live window needs no poll at all.
            if (truncated) {
              ensureFallbackTimers();
              clearHeartbeatTimer();
            } else {
              clearPollAndReconnect();
              // Complete-live: no poll runs, so arm the revocation
              // heartbeat to bound stale-claim listener exposure (F2).
              armHeartbeat();
            }
          } else if (!isOffline && pollTimer === null && cacheFallbackTimer === null) {
            cacheFallbackTimer = clock.setTimeout(() => {
              cacheFallbackTimer = null;
              if (disposed || authHalted || !fromCache || isOffline || !deps.isSignedIn()) return;
              live = null;
              liveSignature = '';
              void sync({ silent: true });
              ensureFallbackTimers();
            }, KDS_CACHE_FALLBACK_MS);
          }

          if (fromCache && polledFresh) {
            if (!fetchInFlight) loading = false;
            // The truncated-live poll chain must not depend on a later
            // changed snapshot: re-arm the fallback timers on every early
            // return below when truncation keeps polling engaged.
            if (truncated) ensureFallbackTimers();
            emit();
            return;
          }
          if (
            wasLive &&
            live !== null &&
            !polledFresh &&
            polled.length === 0 &&
            ev.hasDocChanges === false
          ) {
            if (!fetchInFlight) loading = false;
            if (truncated) ensureFallbackTimers();
            emit();
            return;
          }

          const nextSignature = kdsSnapshotSignature(ev.orders);
          const unchanged = shouldSkipUnchangedLiveSnapshot(
            wasLive,
            nextSignature,
            liveSignature,
            polled.length,
            fromCache,
            polledFresh,
          );
          if (unchanged) {
            if (!fetchInFlight) loading = false;
            if (truncated) ensureFallbackTimers();
            emit();
            return;
          }
          liveSignature = nextSignature;
          const preserved = preservePolledOnTruncatedLive(ev.orders, polled, ev.docCount > KDS_LIMIT, polledFresh);
          polled = preserved.polled;
          polledFresh = preserved.polledFresh;
          live = ev.orders;
          publish();
        },
        (err) => {
          const isCurrent = seq === activeListenSeq || (listenerStarting && seq === listenSeq);
          if (disposed || authHalted || !isCurrent) return;
          const code = typeof err?.code === 'string' ? err.code.replace(/^firestore\//, '') : '';
          if (isAuthCode(code)) {
            haltAuth(`Staff session expired or unauthorized (${code}). Please sign in again.`);
            return;
          }
          fallBackToPolling();
        },
      );
      if (disposed || authHalted) {
        nextUnsub();
        connecting = false;
        return;
      }
      if (seq !== listenSeq) {
        // Abandoned by timeout/offline/reset while a newer start owns the
        // latch: drop this listener instead of overwriting the newer unsub.
        nextUnsub();
        return;
      }
      unsub?.();
      unsub = nextUnsub;
      activeListenSeq = seq;
    } catch {
      if (seq === listenSeq) fallBackToPolling();
    } finally {
      if (seq === listenSeq) listenerStarting = false;
    }
  }

  /** (Re)arms the lookback-refresh interval. Extracted because the
   *  History-toggle restart tears it down with the listener timers
   *  (stopTimersAndListener) — without re-arming, the live query's 7-day
   *  window anchor would stop advancing for the life of the mount. */
  function armLookbackTimer() {
    if (lookbackTimer !== null) return;
    lookbackTimer = clock.setInterval(() => {
      if (!disposed && isLive && deps.isSignedIn()) void startLiveListener(true);
    }, KDS_LOOKBACK_REFRESH_MS);
  }

  async function open(): Promise<void> {
    const cached = cache.peek();
    if (cached?.length) {
      polled = cached;
      polledFresh = false;
      publish();
    }
    loading = true;
    emit();
    await startLiveListener();
    if (disposed || authHalted) return;
    armLookbackTimer();
  }

  function retry() {
    if (disposed || authHalted) return;
    void sync({ force: true });
    if (!isLive || fromCache) void startLiveListener();
  }

  function setShowCompleted(next: boolean) {
    if (showCompleted === next) return;
    showCompleted = next;
    publish();
    // The live listener's query shape depends on this flag (status-filtered
    // for the active board, all statuses for History), so a toggle must
    // restart it — otherwise the opened History column keeps showing only
    // the active window (and the closed board keeps streaming completed
    // tickets after History is turned back off). Abandon any in-flight
    // start first (stopTimersAndListener bumps the sequence and clears
    // the latch), or startLiveListener would no-op on `connecting` and
    // leave the old query registered. Silent start: it must not flash a
    // connecting state over the healthy board.
    if (!disposed && !authHalted && !isOffline) {
      connecting = false;
      // stopTimersAndListener also clears the lookback timer; re-arm it
      // after the restart below or the 6h window refresh dies (D1).
      stopTimersAndListener();
      armLookbackTimer();
      void startLiveListener(true);
    }
    if (showCompleted && (!isLive || fromCache)) void sync({ force: true });
  }

  function setHidden(nextHidden: boolean) {
    if (disposed) return;
    hidden = nextHidden;
    if (hidden) {
      hiddenAt = clock.now();
      return;
    }
    const hiddenMs = hiddenAt > 0 ? Math.max(0, clock.now() - hiddenAt) : 0;
    hiddenAt = 0;
    if (!isOffline && deps.isSignedIn()) {
      if (!isLive || fromCache) void sync({ silent: true });
      // Truncated-live mode engages polling without either branch above
      // (live and not from cache): nothing else reschedules the poll chain
      // after a hidden-tab gap, so re-arm it here when polling is engaged.
      if (pollingEngaged()) scheduleNextPoll();
      // Complete-live mode has no poll to resume after a hidden gap; the
      // heartbeat (paused while hidden) is what re-arms the revocation check.
      else armHeartbeat();
      if (shouldReconnectOnVisible({ isOffline, isLive, fromCache, connecting, hiddenMs })) {
        void startLiveListener();
      }
    }
  }

  function setOffline(nextOffline: boolean) {
    if (disposed) return;
    isOffline = nextOffline;
    if (isOffline) {
      // Abandon any pending start so its late settle cannot clobber the
      // listener started when connectivity returns.
      listenSeq++;
      listenerStarting = false;
      connecting = false;
      clearInitialFallback();
      clearCacheFallback();
      emit();
      return;
    }
    emit();
    if ((!isLive || fromCache) && deps.isSignedIn()) {
      void sync({ silent: true });
      if (!connecting) void startLiveListener();
    }
    // Truncated-live mode engages polling without either branch above (live
    // and not from cache): an offline blip lets the poll timer fire while
    // offline, which neither syncs nor reschedules, killing the chain.
    // Nothing else re-arms it — the reconnect interval requires
    // (!isLive || fromCache) and doc changes are not guaranteed — so
    // reschedule here when polling is engaged, mirroring setHidden.
    if (pollingEngaged()) scheduleNextPoll();
    else armHeartbeat();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    // Same empty-board guard as publish(): a feed disposed before its first
    // publish must not erase the last-good cached board open() paints.
    if (orders.length > 0 || !cache.peek()?.length) {
      cache.write(orders);
    }
    stopTimersAndListener();
    listeners.clear();
  }

  function subscribe(listener: (snap: KdsFeedSnapshot) => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return {
    open,
    sync,
    retry,
    setShowCompleted,
    setHidden,
    setOffline,
    haltAuth,
    getSnapshot,
    subscribe,
    dispose,
  };
}
