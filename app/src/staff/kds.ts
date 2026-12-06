// The live kitchen board. Orders come
// from the kds_orders mirror in real time, with one getActiveOrders call on
// open; if the listener fails the board polls every 10 s instead.
import { cart } from '../kiosk/cart.ts';
import { openFeeSheet } from '../kiosk/fee-sheet.ts';
import { peso, sameFeeList, type OrderFee } from '../kiosk/fees.ts';
import { callFn, firebaseDb } from '../kiosk/firebase.ts';
import { glyph, type IconName } from '../kiosk/icons.ts';
import { playOrderChime, setSound, soundEnabled, unlockAudio } from './chime.ts';
import { peekCache, writeCache } from './cache.ts';
import {
  KDS_LIMIT,
  KDS_LOOKBACK_MS,
  dispatchNote,
  elapsedColor,
  feesOf,
  feesTotalOf,
  filterOrders,
  formatElapsed,
  isClosedKdsStatus,
  isDelayed,
  itemsTotalOf,
  kdsOrderFromDoc,
  kdsSnapshotSignature,
  kdsTabTitle,
  mapsDirectionsUrl,
  mergeKdsOrders,
  numText,
  qtyOf,
  shouldReconnectOnVisible,
  shouldSkipUnchangedLiveSnapshot,
  type KdsOrder,
  type TypeFilter,
} from './kds-data.ts';
import { fnError, isAuthCode, isAuthErrorText, logout, type Staff } from './session.ts';
import { bindStaffNav, staffNav } from './nav.ts';
import { ERROR, INK, INK_SOFT, PLATE, SUCCESS, cameFromApp, esc, go, icon, showDialog, staffSnack } from './ui.ts';

const POLL_MS = 20_000;
const RECONNECT_MS = 60_000;
const INITIAL_FALLBACK_MS = 4_000;
const CACHE_FALLBACK_MS = 8_000;
const LOOKBACK_REFRESH_MS = 6 * 60 * 60 * 1000;
const CANCEL_REASONS = ['Item Out of Stock', 'Customer Requested Cancellation', 'Duplicate / Test Order', 'Store Closing / Capacity'];

type Column = 'Pending' | 'Preparing' | 'Ready' | 'Completed';
const COLUMNS: { status: Column; title: string; tab: string; icon: IconName; cls: string; tone: string; empty: string; emptyIcon: IconName }[] = [
  { status: 'Pending', title: '1. PENDING QUEUE', tab: 'PENDING', icon: 'hourglass_top_outlined', cls: 'pending', tone: 'plate', empty: 'No orders in queue.', emptyIcon: 'hourglass_empty_outlined' },
  { status: 'Preparing', title: '2. PREPARING NOW', tab: 'COOKING', icon: 'outdoor_grill_outlined', cls: 'preparing', tone: 'card', empty: 'Grill & fryer are clear.', emptyIcon: 'outdoor_grill_outlined' },
  { status: 'Ready', title: '3. READY FOR PICKUP / RIDER', tab: 'READY', icon: 'done_all_rounded', cls: 'ready', tone: 'green', empty: 'No orders ready for pickup.', emptyIcon: 'check_circle_outline_rounded' },
  { status: 'Completed', title: '4. DONE / HISTORY', tab: 'DONE', icon: 'history_rounded', cls: 'done', tone: 'rule', empty: 'No completed orders yet.', emptyIcon: 'check_circle_outline_rounded' },
];

export function mountKds(root: HTMLElement, getStaff: () => Staff | null): () => void {
  let polled: KdsOrder[] = [];
  let polledFresh = false;
  let live: KdsOrder[] | null = null;
  let orders: KdsOrder[] = [];
  let isLive = false;
  let fromCache = false;
  let isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  let connecting = false;
  let loading = false;
  let error: string | null = null;
  let truncated = false;
  let scanned = 0;
  let typeFilter: TypeFilter = 'ALL';
  let query = '';
  let showCompleted = false;
  let now = Date.now();
  let knownPending = new Set<string>();
  let initialDone = false;
  let tab = 0;
  const checked = new Set<string>();
  const updating = new Set<string>();
  let unsub: (() => void) | null = null;
  let pollTimer = 0;
  let reconnectTimer = 0;
  let initialFallbackTimer = 0;
  let cacheFallbackTimer = 0;
  let lookbackTimer = 0;
  let searchTimer = 0;
  let scrollTarget: number | null = null;
  let scrollUnlockTimer = 0;
  let clock = 0;
  let wakeLock: { release: () => Promise<void> } | null = null;
  const baseTitle = document.title || 'Luna Live Operations';
  let detachBackgroundListeners: (() => void) | null = null;
  let activePrintCleanup: (() => void) | null = null;
  let fetchInFlight = false;
  let fetchSeq = 0;
  let liveSignature = '';
  let hiddenAt = document.hidden ? Date.now() : 0;
  // Markup last written to the header and banner; an unchanged feed must not
  // re-create those buttons (it drops focus and eats taps meant for them).
  let barHtml: string | null = null;
  let bannerHtml: string | null = null;
  let authHalted = false;
  let disposed = false;
  let lastCacheWriteAt: number | null = null;

  const back = cameFromApp();
  root.innerHTML = `<div class="staff-shell staff-shell--locked">
${staffNav('kds', getStaff())}
<div class="kds">
  <header class="kbar" data-bar></header>
  <div class="kctl" data-ctl></div>
  <div data-banner></div>
  <main class="kboard" data-board></main>
</div></div>`;
  const unbindNav = bindStaffNav(root, getStaff);
  const bar = root.querySelector<HTMLElement>('[data-bar]')!;
  const ctl = root.querySelector<HTMLElement>('[data-ctl]')!;
  const banner = root.querySelector<HTMLElement>('[data-banner]')!;
  const board = root.querySelector<HTMLElement>('[data-board]')!;
  const wideMq = matchMedia('(min-width: 960px)');

  // ---- data ----

  function publish() {
    const all = mergeKdsOrders(live ?? [], polled, polledFresh);
    const visible = showCompleted ? all : all.filter((o) => !isClosedKdsStatus(o.status));
    const activeIds = new Set(all.map((o) => String(o.id ?? '')));
    for (const key of checked) {
      const sep = key.lastIndexOf('_');
      const orderId = sep > 0 ? key.slice(0, sep) : key;
      if (!activeIds.has(orderId)) checked.delete(key);
    }
    checkNewOrders(visible);
    orders = visible;
    const cacheNow = Date.now();
    if (lastCacheWriteAt === null || cacheNow - lastCacheWriteAt >= 2_000) {
      writeCache('kds-board', orders);
      lastCacheWriteAt = cacheNow;
    }
    loading = false;
    renderAll();
  }

  function checkNewOrders(fresh: KdsOrder[]) {
    const ids = new Set(fresh.filter((o) => o.status === 'Pending').map((o) => String(o.id ?? o.orderNumber)));
    document.title = kdsTabTitle(ids.size, baseTitle);
    if (initialDone) {
      const arrivals = [...ids].filter((id) => !knownPending.has(id)).length;
      if (arrivals) {
        playOrderChime();
        staffSnack(`New order received (${arrivals} incoming)`, PLATE);
      }
    }
    knownPending = ids;
    initialDone = true;
  }

  async function fetchActive(silent = false, force = false) {
    if (authHalted || !getStaff()) return;
    if (silent && !force && fetchInFlight) return;
    const seq = ++fetchSeq;
    fetchInFlight = true;
    if (!silent) loading = true;
    error = null;
    renderBar();
    renderBanner();
    try {
      const data = await callFn<{ success?: boolean; orders?: KdsOrder[]; message?: string; truncated?: boolean; scanned?: number }>('getActiveOrders', { includeCompleted: showCompleted });
      if (disposed || seq !== fetchSeq) return;
      if (data.success === true) {
        polled = data.orders ?? [];
        polledFresh = true;
        if (!isLive || fromCache) {
          live = null;
          liveSignature = '';
        }
        // The callable reports when its scan budget stopped before the board
        // was full; without surfacing it a partial board looks complete.
        truncated = data.truncated === true;
        scanned = typeof data.scanned === 'number' && Number.isFinite(data.scanned) ? data.scanned : 0;
        publish();
      } else {
        error = data.message ?? 'Failed to load active orders.';
        loading = false;
        renderAll();
      }
    } catch (e) {
      if (disposed || seq !== fetchSeq) return;
      const fe = fnError(e);
      if (fe && isAuthCode(fe.code)) {
        haltOnAuthError(`Staff session expired or unauthorized (${fe.code}). Please sign in again.`);
        return;
      }
      error = fe
        ? `Could not load live orders: ${fe.message}`
        : 'Connection error while loading live orders. Tap RETRY to sync.';
      loading = false;
      renderAll();
    } finally {
      if (seq === fetchSeq) fetchInFlight = false;
    }
  }

  function acquireWakeLock() {
    if (disposed || authHalted || document.hidden || wakeLock) return;
    const wl = (navigator as Navigator & { wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void>; addEventListener?: (t: string, fn: () => void) => void }> } }).wakeLock;
    if (!wl?.request) return;
    void wl.request('screen').then(
      (sentinel) => {
        if (disposed || authHalted || document.hidden) {
          void sentinel.release().catch(() => {});
          return;
        }
        wakeLock = sentinel;
        sentinel.addEventListener?.('release', () => {
          if (wakeLock === sentinel) wakeLock = null;
        });
      },
      () => {},
    );
  }

  function releaseWakeLock() {
    const current = wakeLock;
    wakeLock = null;
    if (current) void current.release().catch(() => {});
  }

  function ensureFallbackTimers() {
    pollTimer ||= window.setInterval(() => {
      if (!document.hidden && !isOffline && getStaff()) void fetchActive(true);
    }, POLL_MS);
    reconnectTimer ||= window.setInterval(() => {
      if (!disposed && !isOffline && (!isLive || fromCache) && !connecting && getStaff()) void startLiveListener();
    }, RECONNECT_MS);
  }

  function stopBackgroundActivity() {
    unsub?.();
    unsub = null;
    clearTimeout(initialFallbackTimer);
    initialFallbackTimer = 0;
    clearTimeout(cacheFallbackTimer);
    cacheFallbackTimer = 0;
    clearTimeout(searchTimer);
    searchTimer = 0;
    clearScrollLock();
    clearInterval(pollTimer);
    pollTimer = 0;
    clearInterval(reconnectTimer);
    reconnectTimer = 0;
    clearInterval(lookbackTimer);
    lookbackTimer = 0;
    clearInterval(clock);
    clock = 0;
    releaseWakeLock();
    detachBackgroundListeners?.();
    detachBackgroundListeners = null;
    activePrintCleanup?.();
    activePrintCleanup = null;
    document.title = baseTitle;
  }

  function haltOnAuthError(message: string) {
    authHalted = true;
    fetchSeq++;
    fetchInFlight = false;
    stopBackgroundActivity();
    connecting = false;
    isLive = false;
    loading = false;
    error = message;
    if (!disposed) renderAll();
  }

  function fallBackToPolling() {
    unsub?.();
    unsub = null;
    liveSignature = '';
    // Drop the retained live snapshot: publish() merges live over polled, so
    // keeping it would pin every ticket to the status it had when the listener
    // died and hide changes other staff make while polling is in charge.
    live = null;
    polledFresh = false;
    clearTimeout(initialFallbackTimer);
    initialFallbackTimer = 0;
    clearTimeout(cacheFallbackTimer);
    cacheFallbackTimer = 0;
    connecting = false;
    isLive = false;
    if (disposed || authHalted) return;
    renderBar();
    if (!polled.length) void fetchActive(true);
    ensureFallbackTimers();
  }

  async function startLiveListener(silent = false) {
    if (disposed || authHalted || connecting) return;
    if (!silent) {
      connecting = true;
      renderBar();
    }
    clearTimeout(initialFallbackTimer);
    initialFallbackTimer = window.setTimeout(() => {
      initialFallbackTimer = 0;
      if (disposed || authHalted || (isLive && !fromCache)) return;
      clearTimeout(cacheFallbackTimer);
      cacheFallbackTimer = 0;
      connecting = false;
      live = null;
      liveSignature = '';
      renderBar();
      if (!polled.length && getStaff()) void fetchActive(true);
      ensureFallbackTimers();
    }, INITIAL_FALLBACK_MS);
    try {
      const [db, fs] = await Promise.all([firebaseDb(), import('firebase/firestore')]);
      if (disposed || authHalted) {
        connecting = false;
        return;
      }
      unsub?.();
      const q = fs.query(
        fs.collection(db, 'kds_orders'),
        fs.where('ts', '>=', fs.Timestamp.fromMillis(Date.now() - KDS_LOOKBACK_MS)),
        fs.orderBy('ts', 'desc'),
        fs.limit(KDS_LIMIT),
      );
      const toDate = (ts: unknown) => (ts instanceof fs.Timestamp ? ts.toDate() : null);
      unsub = fs.onSnapshot(
        q,
        { includeMetadataChanges: true },
        (snap) => {
          if (disposed || authHalted) return;
          connecting = false;
          const wasLive = isLive;
          isLive = true;
          fromCache = snap.metadata.fromCache;
          if (!fromCache) {
            clearTimeout(initialFallbackTimer);
            initialFallbackTimer = 0;
            clearTimeout(cacheFallbackTimer);
            cacheFallbackTimer = 0;
            clearInterval(pollTimer);
            pollTimer = 0;
            clearInterval(reconnectTimer);
            reconnectTimer = 0;
            fetchSeq++;
            fetchInFlight = false;
            // A fresh server snapshot supersedes any prior polling error or
            // fallback-scan truncation warning, even if the listener had
            // previously delivered a cached snapshot (`wasLive === true`).
            error = null;
            truncated = snap.docs.length >= KDS_LIMIT;
            scanned = snap.docs.length;
          } else if (!isOffline && !pollTimer && !cacheFallbackTimer) {
            // Firestore keeps onSnapshot open (without firing its error callback)
            // when a tablet's WebChannel stalls in cache-only mode. Fall back to
            // callable polling if a server snapshot does not arrive shortly.
            cacheFallbackTimer = window.setTimeout(() => {
              cacheFallbackTimer = 0;
              if (disposed || authHalted || !fromCache || isOffline || !getStaff()) return;
              live = null;
              liveSignature = '';
              void fetchActive(true);
              ensureFallbackTimers();
            }, CACHE_FALLBACK_MS);
          }
          if (fromCache && polledFresh) {
            if (!fetchInFlight) loading = false;
            renderBar();
            renderBanner();
            return;
          }
          if (
            wasLive &&
            live !== null &&
            !polledFresh &&
            polled.length === 0 &&
            typeof snap.docChanges === 'function' &&
            snap.docChanges().length === 0
          ) {
            if (!fetchInFlight) loading = false;
            renderBar();
            renderBanner();
            return;
          }
          const nextLive = snap.docs.map((d) => kdsOrderFromDoc(d.id, d.data(), toDate));
          const nextSignature = kdsSnapshotSignature(nextLive);
          // includeMetadataChanges makes the listener fire for cache/server
          // flips that leave the documents untouched. Rebuilding every card for
          // those steals scroll position and burns the tablet's CPU, so only the
          // feed indicator is redrawn.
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
            renderBar();
            renderBanner();
            return;
          }
          liveSignature = nextSignature;
          polled = [];
          polledFresh = false;
          live = nextLive;
          publish();
        },
        (err) => {
          if (disposed || authHalted) return;
          const code = typeof (err as { code?: unknown })?.code === 'string'
            ? String((err as { code: string }).code).replace(/^firestore\//, '')
            : '';
          if (isAuthCode(code)) {
            haltOnAuthError(`Staff session expired or unauthorized (${code}). Please sign in again.`);
            return;
          }
          fallBackToPolling();
        },
      );
    } catch {
      fallBackToPolling();
    }
  }

  async function startFeeds() {
    loading = true;
    renderBar();
    await startLiveListener();
    if (disposed || authHalted) return;
    lookbackTimer ||= window.setInterval(() => {
      if (!disposed && isLive && getStaff()) void startLiveListener(true);
    }, LOOKBACK_REFRESH_MS);
  }

  async function updateStatus(orderId: string, status: string, cancellationReason?: string) {
    if (disposed || authHalted || updating.has(orderId)) return;
    updating.add(orderId);
    renderBoard();
    try {
      const data = await callFn<{ success?: boolean; message?: string; changed?: boolean }>('updateOrderStatus', {
        orderId,
        status,
        ...(cancellationReason ? { cancellationReason } : {}),
      });
      if (disposed) return;
      if (data.success === true) {
        // A duplicate tap (two tablets, or a resync after the board moved) is
        // not an update: say what happened instead of claiming a change.
        if (data.changed === false) staffSnack(`Order already ${status}`, INK_SOFT);
        else staffSnack(`Order updated: ${status}`, SUCCESS);
        if (!isLive || fromCache || data.changed === false) await fetchActive(true, true);
      } else {
        staffSnack(`Error: ${data.message}`, ERROR);
      }
    } catch (e) {
      if (disposed) return;
      const err = fnError(e);
      if (err && isAuthCode(err.code)) {
        updating.delete(orderId);
        const msg = 'Staff session expired. Sign in again to update orders.';
        haltOnAuthError(msg);
        staffSnack(msg, ERROR);
      } else {
        staffSnack(err?.message || 'Failed to update status. Connection error.', ERROR);
      }
    } finally {
      updating.delete(orderId);
      if (!disposed && !authHalted) renderBoard();
    }
  }

  /** Opens the fee sheet for one order and saves what staff leave in it. */
  async function editFees(o: KdsOrder) {
    const orderId = String(o.id ?? '');
    if (!orderId || disposed || authHalted || updating.has(orderId)) return;
    const current = feesOf(o);
    const next = await openFeeSheet({
      fees: current,
      baseTotal: itemsTotalOf(o),
      subtitle: `#${String(o.orderNumber ?? orderId)} · ${(o.customerName ?? 'Customer').trim()}`,
    });
    if (!next || disposed) return;
    if (sameFeeList(next, current)) return;
    await saveFees(orderId, next);
  }

  async function saveFees(orderId: string, fees: OrderFee[]) {
    if (disposed || authHalted || updating.has(orderId)) return;
    updating.add(orderId);
    renderBoard();
    try {
      const data = await callFn<{ success?: boolean; message?: string; changed?: boolean; totalAmount?: number }>('updateOrderFees', {
        orderId,
        fees: fees.map((f) => ({ label: f.label, amount: f.amount })),
      });
      if (disposed) return;
      if (data.success === true) {
        staffSnack(
          fees.length ? `Fees saved · new total ${peso(data.totalAmount ?? 0)}` : 'Fees cleared',
          SUCCESS,
        );
        if (!isLive || fromCache || data.changed === false) await fetchActive(true, true);
      } else {
        staffSnack(`Error: ${data.message}`, ERROR);
      }
    } catch (e) {
      if (disposed) return;
      const err = fnError(e);
      if (err && isAuthCode(err.code)) {
        updating.delete(orderId);
        const msg = 'Staff session expired. Sign in again to change fees.';
        haltOnAuthError(msg);
        staffSnack(msg, ERROR);
      } else {
        staffSnack(err?.message || 'Failed to save fees. Connection error.', ERROR);
      }
    } finally {
      updating.delete(orderId);
      if (!disposed && !authHalted) renderBoard();
    }
  }

  function toggleSound() {
    setSound(!soundEnabled);
    if (soundEnabled) {
      playOrderChime();
      staffSnack('Audio Alert Enabled (Chime tested)', SUCCESS);
    } else {
      staffSnack('Audio Alert Muted', INK_SOFT);
    }
    renderBar();
  }

  function clearScrollLock() {
    clearTimeout(scrollUnlockTimer);
    scrollUnlockTimer = 0;
    scrollTarget = null;
  }

  // signOut must finish before the page unloads, or the Auth row stays in
  // IndexedDB and customer pages still treat this browser as staff.
  function exit() {
    cart.clear();
    void logout().then(() => go('/'));
  }

  // ---- rendering ----

  function feedState() {
    if (isOffline) return { color: ERROR, short: 'Offline', long: 'Offline (cached)', label: 'Connection offline, showing cached orders' };
    if (isLive && fromCache) return { color: '#B45309', short: 'Cached', long: 'Reconnecting (cached)', label: 'Reconnecting to live orders, showing cached data' };
    if (isLive) return { color: SUCCESS, short: 'Live', long: 'Live', label: 'Orders update live' };
    if (connecting) return { color: INK_SOFT, short: 'Connecting', long: 'Connecting…', label: 'Connecting to live orders' };
    return { color: '#B45309', short: '10s', long: 'Auto-sync every 10s', label: 'Live updates unavailable, refreshing every 10 seconds' };
  }

  function renderBar() {
    const staff = getStaff();
    const feed = feedState();
    const admin = staff?.isAdmin ?? false;
    const spin = '<span class="kbar__spin" aria-hidden="true"></span>';
    const sync = `<button type="button" class="kbar__ib kbar__ib--sync" data-act="sync" title="Sync Orders Now" aria-label="Sync Orders Now"${loading || authHalted ? ' disabled' : ''}>${loading ? spin : icon('sync_rounded')}</button>`;
    const html = `
  ${back ? `<button type="button" class="kbar__back" data-act="back" aria-label="Back" title="Back">${icon('arrow_back')}</button>` : ''}
  <div class="kbar__title${back ? '' : ' kbar__title--solo'}">
    <span class="kbar__logo"><picture><source srcset="/img/luna-logo-240.avif" type="image/avif"><img src="/kiosk/images/luna_logo.webp" alt="" width="24" height="28" decoding="async"></picture></span>
    <div class="kbar__text">
      <h1 class="kbar__name"><span class="kbar__long">LUNA LIVE OPERATIONS</span><span class="kbar__short">LIVE KDS</span></h1>
      <div class="kbar__status">
        <span class="kbar__dot${isLive && !fromCache && !isOffline ? ' is-live' : ''}" style="background:${feed.color}"></span>
        <span class="kbar__feed mb" role="status" aria-label="${esc(feed.label)}"><span class="kbar__long">Purok 5 Kiosk · ${esc(feed.long)}</span><span class="kbar__short">${esc(feed.short)}</span></span>
        <span class="kbar__role${admin ? ' kbar__role--admin' : ''}">${admin ? 'ADMIN' : 'STAFF'}</span>
      </div>
    </div>
  </div>
  <div class="kbar__actions kbar__actions--wide">
    <button type="button" class="kbar__ib${soundEnabled ? '' : ' is-off'}" data-act="sound" title="${soundEnabled ? 'Audio Alerts: ON (Tap to Mute)' : 'Audio Alerts: MUTED (Tap to Enable)'}" aria-label="${soundEnabled ? 'Mute audio alerts' : 'Enable audio alerts'}" aria-pressed="${soundEnabled}">${icon(soundEnabled ? 'volume_up_rounded' : 'volume_off_rounded')}</button>
    ${sync}
    <a class="kbar__pos" href="/kiosk/menu">${icon('point_of_sale_outlined')}<span>POS WALK-IN</span></a>
    <button type="button" class="kbar__ib kbar__ib--exit" data-act="exit" title="Exit Staff Portal" aria-label="Exit Staff Portal">${icon('logout_rounded')}</button>
  </div>
  <div class="kbar__actions kbar__actions--narrow">
    ${sync}
    <a class="kbar__pos" href="/kiosk/menu">${icon('point_of_sale_outlined')}<span>POS</span></a>
    <button type="button" class="kbar__ib kbar__ib--more" data-act="menu" title="Staff Menu" aria-label="Staff Menu" aria-haspopup="menu">${icon('more_vert')}</button>
  </div>`;
    if (html === barHtml) return;
    barHtml = html;
    bar.innerHTML = html;
  }

  function chip(value: TypeFilter, ico?: IconName) {
    const on = typeFilter === value;
    return `<button type="button" class="kchip" data-filter="${value}" aria-pressed="${on}">${ico ? icon(ico) : ''}<span>${value.toUpperCase()}</span></button>`;
  }

  function renderControls() {
    ctl.innerHTML = `
  <div class="kctl__chips">${chip('ALL')}${chip('Delivery', 'motorcycle_outlined')}${chip('Pickup', 'storefront_outlined')}${chip('Walk-In', 'shopping_bag_outlined')}${chip('Others', 'receipt_long_outlined')}</div>
  <label class="ksearch">${icon('search_rounded')}<span class="sr-only">Search orders</span><input type="search" data-search placeholder="Search orders..." value="${esc(query)}" autocomplete="off" enterkeyhint="search"><button type="button" class="ksearch__clear" data-act="clear" aria-label="Clear search"${query ? '' : ' hidden'}>${icon('clear_rounded')}</button></label>
  <button type="button" class="khist" data-act="history" aria-pressed="${showCompleted}">${icon(showCompleted ? 'check_box_outlined' : 'check_box_outline_blank_outlined')}<span>HISTORY</span></button>`;
  }

  function syncControls() {
    for (const b of ctl.querySelectorAll<HTMLElement>('[data-filter]')) b.setAttribute('aria-pressed', String(b.dataset.filter === typeFilter));
    const h = ctl.querySelector<HTMLElement>('[data-act=history]')!;
    h.setAttribute('aria-pressed', String(showCompleted));
    const historyIcon = h.querySelector<HTMLElement>('.icon');
    if (historyIcon) historyIcon.textContent = glyph(showCompleted ? 'check_box_outlined' : 'check_box_outline_blank_outlined');
    ctl.querySelector<HTMLElement>('[data-act=clear]')!.hidden = !query;
  }

  function renderBanner() {
    let html = '';
    if (error !== null) {
      const auth = authHalted || isAuthErrorText(error);
      html = `
  <div class="kerr" role="alert">${icon('warning_amber_rounded')}<span class="kerr__text">${esc(error)}</span>
    ${auth ? '<button type="button" class="kerr__btn kerr__btn--auth" data-act="signin">SIGN IN</button>' : ''}
    ${authHalted ? '' : '<button type="button" class="kerr__btn" data-act="retry">RETRY</button>'}
  </div>`;
    } else if (isOffline || (isLive && fromCache)) {
      const msg = isOffline
        ? 'Connection offline — showing cached orders. New orders will sync when back online.'
        : 'Reconnecting to live feed — showing cached orders.';
      html = `
  <div class="kerr kerr--warn" role="status">${icon('warning_amber_rounded')}<span class="kerr__text">${esc(msg)}</span>
    <button type="button" class="kerr__btn" data-act="retry">SYNC</button>
  </div>`;
    } else if (truncated) {
      html = `
  <div class="kerr kerr--warn" role="status">${icon('warning_amber_rounded')}<span class="kerr__text">Partial board — the order scan stopped after ${scanned} orders, so older active orders may be missing.</span>
    <button type="button" class="kerr__btn" data-act="retry">SYNC</button>
  </div>`;
    }
    if (html === bannerHtml) return;
    bannerHtml = html;
    banner.innerHTML = html;
  }

  function card(o: KdsOrder): string {
    const id = String(o.id ?? '');
    const num = String(o.orderNumber ?? id);
    const name = (o.customerName ?? 'Customer').trim();
    const phone = (o.customerPhone ?? '').trim();
    const addr = (o.customerAddress ?? '').trim();
    const type = o.type ?? 'Walk-In';
    const paid = (o.paymentStatus ?? 'NOT PAID').toUpperCase() === 'PAID';
    const method = o.paymentMethod ?? 'Cash';
    const status = o.status ?? 'Pending';
    const ts = o.timestamp ?? '';
    const total = numText(o.total ?? 0);
    const lower = type.toLowerCase();
    const delivery = lower.includes('delivery');
    const pickup = lower.includes('pickup');
    const others = lower.includes('others');
    const delayed = isDelayed(o, now);
    const elapsed = formatElapsed(ts, now);
    const color = delayed ? INK : elapsedColor(ts, now);
    const busy = updating.has(id);
    const locked = busy || authHalted;
    const lat = typeof o.lat === 'number' ? o.lat : null;
    const lng = typeof o.lng === 'number' ? o.lng : null;

    const items = (o.items ?? [])
      .map((it, idx) => {
        const key = `${id}_${idx}`;
        const on = checked.has(key);
        return `<button type="button" class="kitem${on ? ' is-done' : ''}" data-check="${esc(key)}" aria-pressed="${on}">
        <span class="kitem__box">${on ? icon('check') : ''}</span>
        <span class="kitem__qty">${qtyOf(it)}x</span>
        <span class="kitem__text"><span class="kitem__name">${esc(it.name ?? 'Item')}</span>${it.variant ? `<span class="kitem__variant">${esc(it.variant)}</span>` : ''}</span>
      </button>`;
      })
      .join('');

    let action: string;
    const next = status === 'Pending' ? ['START PREPARING', 'Preparing', 'plate', 'outdoor_grill_outlined'] : status === 'Preparing' ? ['MARK AS READY', 'Ready', 'green', 'done_all_rounded'] : status === 'Ready' ? ['COMPLETE & DISPATCH', 'Completed', 'paper', 'task_alt_rounded'] : null;
    if (next) {
      const [label, to, tone, ico] = next as [string, string, string, IconName];
      action = `<button type="button" class="kact kact--${tone}" data-status="${to}" data-id="${esc(id)}"${locked ? ' disabled' : ''}>${icon(busy ? 'hourglass_top_rounded' : ico)}<span>${busy ? 'UPDATING...' : esc(label)}</span></button>`;
    } else {
      action = `<p class="kact-done">ORDER ${esc(status)}</p>`;
    }

    const fees = feesOf(o);
    const feesSum = feesTotalOf(o);
    const closed = isClosedKdsStatus(status);
    const feeLines = fees.length
      ? `<ul class="kcard__fees" aria-label="Fees added to this order">${fees
          .map((f) => `<li class="kfee"><span class="kfee__name">${esc(f.label)}</span><span class="kfee__amt">+₱${f.amount}</span></li>`)
          .join('')}</ul>`
      : '';

    return `
<article class="kcard${delayed ? ' is-delayed' : ''}" data-card-id="${esc(id)}">
  <div class="kcard__top">
    <div class="kcard__ids">
      <span class="kcard__num">#${esc(num)}</span>
      <button type="button" class="kcard__ib" data-ticket="${esc(id)}" title="Kitchen Slip Ticket" aria-label="Kitchen slip ticket for #${esc(num)}">${icon('receipt_long_outlined')}</button>
      ${delivery ? `<button type="button" class="kcard__ib kcard__ib--copy" data-copy="${esc(id)}" title="Copy Delivery Dispatch Note" aria-label="Copy dispatch note for #${esc(num)}">${icon('copy_rounded')}</button>` : ''}
    </div>
    <span class="kcard__age${delayed ? ' is-delayed' : ''}" data-age style="color:${color}">${icon(delayed ? 'warning_amber_rounded' : 'access_time_rounded')}<span data-age-text>${esc(delayed ? `DELAYED (${elapsed})` : elapsed)}</span></span>
  </div>
  <div class="kcard__pills">
    <span class="kpill kpill--${delivery ? 'delivery' : pickup ? 'pickup' : others ? 'others' : 'walkin'}">${icon(delivery ? 'motorcycle_outlined' : pickup ? 'storefront_outlined' : others ? 'receipt_long_outlined' : 'shopping_bag_outlined')}<span>${esc(type.toUpperCase())}</span></span>
    <span class="kpill kpill--${paid ? 'paid' : 'collect'}">${esc(paid ? `PAID (${method})` : `COLLECT ₱${total}`)}</span>
  </div>
  <div class="kcard__who">
    <span class="kcard__name">${esc(name)}</span>
    ${phone ? `<a class="kcard__phone" href="tel:${esc(phone)}">${icon('phone_outlined')}<span>${esc(phone)}</span></a>` : ''}
  </div>
  ${
    delivery && addr
      ? `<div class="kcard__addr">${icon('place_outlined')}<span class="kcard__addrtext">${esc(addr)}</span>${
          lat !== null && lng !== null ? `<a class="kcard__map" href="${esc(mapsDirectionsUrl(lat, lng))}" target="_blank" rel="noopener">MAP</a>` : ''
        }</div>`
      : ''
  }
  <hr class="kcard__rule">
  <div class="kcard__items">${items}</div>
  ${feeLines}
  <div class="kcard__total">
    <span class="kcard__sum"><span class="kcard__tlabel">${delivery && !feesSum ? 'FOOD TOTAL: ' : 'TOTAL: '}</span><span class="kcard__tval">₱${esc(total)}</span></span>
    <div class="kcard__acts">
      ${closed ? '' : `<button type="button" class="kcard__fee${feesSum ? ' is-set' : ''}" data-fee="${esc(id)}"${locked ? ' disabled' : ''} title="Add or edit fees" aria-label="Add or edit fees for order #${esc(num)}">${icon('payments_rounded')}<span>${feesSum ? 'FEES' : 'FEE'}</span></button>`}
      ${status === 'Pending' ? `<button type="button" class="kcard__cancel" data-cancel="${esc(id)}"${locked ? ' disabled' : ''}>Cancel</button>` : ''}
    </div>
  </div>
  ${action}
</article>`;
  }

  function list(col: (typeof COLUMNS)[number], rows: KdsOrder[]): string {
    if (!rows.length) return `<div class="kempty">${icon(col.emptyIcon)}<p>${col.empty}</p></div>`;
    return `<div class="klist">${rows.map(card).join('')}</div>`;
  }

  function buckets() {
    const filtered = filterOrders(orders, typeFilter, query);
    return {
      Pending: filtered.filter((o) => o.status === 'Pending'),
      Preparing: filtered.filter((o) => o.status === 'Preparing'),
      Ready: filtered.filter((o) => o.status === 'Ready'),
      Completed: filtered.filter((o) => isClosedKdsStatus(o.status)),
    } satisfies Record<Column, KdsOrder[]>;
  }

  const badge = (n: number, tone: string) => `<span class="kbadge kbadge--${tone}">${n}</span>`;

  let layout: 'wide' | 'tabs' | null = null;
  let layoutCols = 0;
  const lastHtml = new Map<string, string>();

  function renderBoard() {
    const b = buckets();
    if (wideMq.matches) {
      const cols = COLUMNS.filter((c) => c.status !== 'Completed' || showCompleted);
      if (layout !== 'wide' || layoutCols !== cols.length) {
        layout = 'wide';
        layoutCols = cols.length;
        lastHtml.clear();
        board.className = 'kboard kboard--wide';
        board.innerHTML = cols
          .map(
            (c) => `<section class="kcol" aria-labelledby="kcol-${c.cls}">
  <h2 class="kcol__head kcol__head--${c.cls}" id="kcol-${c.cls}">${icon(c.icon)}<span class="kcol__title">${c.title}</span><span class="kcol__count" data-count="${c.status}"></span></h2>
  <div class="kcol__body" data-list="${c.status}"></div>
</section>`,
          )
          .join('');
      }
      for (const c of cols) {
        board.querySelector(`[data-count="${c.status}"]`)!.textContent = String(b[c.status].length);
        const listEl = board.querySelector<HTMLElement>(`[data-list="${c.status}"]`)!;
        const html = list(c, b[c.status]);
        if (lastHtml.get(c.status) !== html) {
          const prevScroll = listEl.scrollTop;
          listEl.innerHTML = html;
          lastHtml.set(c.status, html);
          listEl.scrollTop = prevScroll;
        }
      }
      return;
    }
    if (layout !== 'tabs') {
      layout = 'tabs';
      clearScrollLock();
      lastHtml.clear();
      board.className = 'kboard kboard--tabs';
      board.innerHTML = `
<div class="ktabs" role="tablist">${COLUMNS.map((c, i) => `<button type="button" class="ktab" role="tab" id="ktab-${i}" aria-controls="kpane-${i}" data-tab="${i}"><span class="ktab__in"><span>${c.tab}</span><span data-tabcount="${i}"></span></span></button>`).join('')}</div>
<div class="kpanes" data-panes>${COLUMNS.map((c, i) => `<div class="kpane" role="tabpanel" id="kpane-${i}" aria-labelledby="ktab-${i}" data-list="${c.status}"></div>`).join('')}</div>`;
      const panes = board.querySelector<HTMLElement>('[data-panes]')!;
      panes.scrollLeft = tab * panes.clientWidth;
      panes.addEventListener('pointerdown', clearScrollLock, { passive: true });
      panes.addEventListener('touchstart', clearScrollLock, { passive: true });
      panes.addEventListener('wheel', clearScrollLock, { passive: true });
      panes.addEventListener('scrollend', clearScrollLock, { passive: true });
      panes.addEventListener('scroll', () => {
        const width = Math.max(1, panes.clientWidth);
        if (scrollTarget !== null) {
          if (Math.abs(panes.scrollLeft - scrollTarget * width) <= 2) {
            clearScrollLock();
          } else {
            return;
          }
        }
        const i = Math.round(panes.scrollLeft / width);
        if (i !== tab) selectTab(i, false);
      }, { passive: true });
    }
    COLUMNS.forEach((c, i) => {
      board.querySelector(`[data-tabcount="${i}"]`)!.innerHTML = badge(b[c.status].length, c.tone);
      const listEl = board.querySelector<HTMLElement>(`[data-list="${c.status}"]`)!;
      const html = list(c, b[c.status]);
      if (lastHtml.get(c.status) !== html) {
        const prevScroll = listEl.scrollTop;
        listEl.innerHTML = html;
        lastHtml.set(c.status, html);
        listEl.scrollTop = prevScroll;
      }
    });
    syncTabs();
  }

  function selectTab(i: number, scroll: boolean) {
    tab = i;
    if (tab === 3 && !showCompleted) {
      showCompleted = true;
      publish();
      if (!isLive || fromCache) void fetchActive(false);
    } else {
      syncTabs();
    }
    if (scroll) {
      const panes = board.querySelector<HTMLElement>('[data-panes]');
      if (panes) {
        const targetLeft = tab * panes.clientWidth;
        const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (!reduced && Math.abs(panes.scrollLeft - targetLeft) > 2) {
          scrollTarget = tab;
          clearTimeout(scrollUnlockTimer);
          scrollUnlockTimer = window.setTimeout(clearScrollLock, 700);
        } else {
          clearScrollLock();
        }
        panes.scrollTo({
          left: targetLeft,
          behavior: reduced ? 'auto' : 'smooth',
        });
      }
    }
  }

  function syncTabs() {
    board.querySelectorAll<HTMLElement>('[data-tab]').forEach((t) => {
      const on = Number(t.dataset.tab) === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    });
  }

  function renderAll() {
    if (disposed) return;
    renderBar();
    // The filter bar is built once at mount; sync it in place so a feed update
    // can never re-create the search input and drop its focus or cursor.
    syncControls();
    renderBanner();
    renderBoard();
  }

  // ---- dialogs and menus ----

  const byId = (id: string) => orders.find((o) => String(o.id ?? '') === id);

  function ticket(o: KdsOrder) {
    const num = o.orderNumber ?? o.id;
    const phone = (o.customerPhone ?? '').trim();
    const addr = (o.customerAddress ?? '').trim();
    const delivery = (o.type ?? '').toLowerCase().includes('delivery');
    const rule = '<p class="kslip__rule">--------------------------------</p>';
    const items = (o.items ?? [])
      .map((i) => `<div class="kslip__item"><span class="kslip__qty">${qtyOf(i)}x </span><span><span class="kslip__name">${esc(i.name ?? '')}</span>${i.variant ? `<span class="kslip__variant">${esc(i.variant)}</span>` : ''}</span></div>`)
      .join('');
    const fees = feesOf(o);
    const feeLines = fees
      .map((f) => `<div class="kslip__fee"><span class="kslip__feename">${esc(f.label)}</span><span class="kslip__feeamt">₱${f.amount}</span></div>`)
      .join('');
    const d = showDialog(`
<h2 class="sdialog__title">${icon('receipt_long_rounded')}<span>KITCHEN TICKET</span></h2><div class="sdialog__content"><div class="kslip">
  <div class="kslip__head">
    <p class="kslip__brand">LUNA BITES &amp; DELIGHTS</p>
    <p class="kslip__sub mb">Purok 5, Magallanes · KITCHEN SLIP</p>
    <p class="kslip__num">#${esc(num)}</p>
    <p class="kslip__type mb">${esc((o.type ?? 'Walk-In').toUpperCase())}</p>
  </div>
  ${rule}
  <p class="kslip__cust mb">Customer: ${esc(o.customerName ?? 'Customer')}</p>
  ${phone ? `<p class="kslip__phone mb">Phone: ${esc(phone)}</p>` : ''}
  ${delivery && addr ? `<p class="kslip__addr mb">Address: ${esc(addr)}</p>` : ''}
  ${rule}
  <div class="kslip__items">${items}</div>
  ${feeLines ? `<div class="kslip__fees">${feeLines}</div>` : ''}
  ${rule}
  <div class="kslip__total"><span>${fees.length ? 'TOTAL' : 'FOOD TOTAL'}:</span><span class="kslip__amt">₱${esc(numText(o.total ?? 0))} (${esc((o.paymentStatus ?? 'NOT PAID').toUpperCase())})</span></div>
  <p class="kslip__pay mb">Payment: ${esc(o.paymentMethod ?? 'Cash')}</p>
</div></div>
<div class="sdialog__actions">
  <button type="button" class="sdialog__text" data-close>CLOSE</button>
  <button type="button" class="sdialog__go" data-print>${icon('print_rounded')}<span>PRINT SLIP</span></button>
</div>`);
    d.querySelector('[data-close]')!.addEventListener('click', () => d.close());
    d.querySelector('[data-print]')!.addEventListener('click', () => {
      activePrintCleanup?.();
      const slipEl = d.querySelector<HTMLElement>('.kslip');
      document.querySelectorAll('.kslip-print').forEach((el) => el.remove());
      let printHost: HTMLDivElement | null = null;
      if (slipEl) {
        printHost = document.createElement('div');
        printHost.className = 'kslip-print';
        printHost.append(slipEl.cloneNode(true));
        document.body.append(printHost);
        document.body.classList.add('is-printing-slip');
      }
      const printMq = window.matchMedia('print');
      let cleaned = false;
      let fallbackTimer = 0;
      const onPrintChange = (e: MediaQueryListEvent) => {
        if (!e.matches) cleanup();
      };
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (activePrintCleanup === cleanup) activePrintCleanup = null;
        clearTimeout(fallbackTimer);
        document.body.classList.remove('is-printing-slip');
        printHost?.remove();
        window.removeEventListener('afterprint', cleanup);
        printMq.removeEventListener('change', onPrintChange);
      };
      activePrintCleanup = cleanup;
      window.addEventListener('afterprint', cleanup);
      printMq.addEventListener('change', onPrintChange);
      d.close();
      window.print();
      fallbackTimer = window.setTimeout(cleanup, 60_000);
      staffSnack('Print dialog opened', SUCCESS);
    });
  }

  function confirmCancel(id: string, num: string) {
    let reason = CANCEL_REASONS[0];
    const d = showDialog(`
<h2 class="sdialog__title">CANCEL ORDER #${esc(num)}?</h2>
<div class="sdialog__content">
  <p class="kcancel__lead mb" id="kcancel-lead">Select cancellation reason:</p>
  <div class="kcancel__list" role="radiogroup" aria-labelledby="kcancel-lead">${CANCEL_REASONS.map((r) => `<button type="button" class="kreason" role="radio" data-reason="${esc(r)}" aria-checked="${r === reason}"><span class="kreason__box"></span><span>${esc(r)}</span></button>`).join('')}</div>
</div>
<div class="sdialog__actions">
  <button type="button" class="sdialog__text" data-close>BACK</button>
  <button type="button" class="sdialog__go sdialog__go--danger" data-confirm>CONFIRM CANCEL</button>
</div>`);
    d.addEventListener('click', (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('button');
      if (!t) return;
      if (t.dataset.reason) {
        reason = t.dataset.reason;
        d.querySelectorAll<HTMLElement>('[data-reason]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.reason === reason)));
      } else if (t.hasAttribute('data-close')) d.close();
      else if (t.hasAttribute('data-confirm')) {
        d.close();
        void updateStatus(id, 'Cancelled', reason);
      }
    });
  }

  function openMenu(anchor: HTMLElement) {
    const r = anchor.getBoundingClientRect();
    const d = showDialog(
      `<div class="kmenu__list" role="menu" style="top:${Math.round(r.top + 4)}px;right:${Math.round(innerWidth - r.right + 4)}px">
  <button type="button" class="kmenu__item" role="menuitem" data-m="sound">${icon(soundEnabled ? 'volume_up_rounded' : 'volume_off_rounded')}<span>${soundEnabled ? 'Mute Chime' : 'Enable Chime'}</span></button>
  <button type="button" class="kmenu__item" role="menuitem" data-m="dashboard">${icon('dashboard_rounded')}<span>Overview</span></button>
  <button type="button" class="kmenu__item" role="menuitem" data-m="menu">${icon('menu_book_rounded')}<span>Menu Manager</span></button>
  <button type="button" class="kmenu__item" role="menuitem" data-m="analytics">${icon('bar_chart_outlined')}<span>Sales Reports</span></button>
  <button type="button" class="kmenu__item" role="menuitem" data-m="notes">${icon('receipt_long_outlined')}<span>Customer Notes</span></button>
  <button type="button" class="kmenu__item kmenu__item--exit" role="menuitem" data-m="logout">${icon('logout_rounded')}<span>Exit Staff Portal</span></button>
</div>`,
      'kmenu',
    );
    d.addEventListener('click', (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('[data-m]');
      if (!t) return;
      d.close();
      if (t.dataset.m === 'sound') toggleSound();
      else if (t.dataset.m === 'dashboard') go('/staff/dashboard');
      else if (t.dataset.m === 'menu') go('/staff/menu');
      else if (t.dataset.m === 'analytics') go('/staff/analytics');
      else if (t.dataset.m === 'notes') go('/staff/notes');
      else exit();
    });
  }

  // ---- events ----

  const onRootClick = (e: Event) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('button');
    if (!t || t.hasAttribute('disabled')) return;
    const act = t.dataset.act;
    if (act === 'back') {
      if (cameFromApp() && history.length > 1) history.back();
      else go('/staff/dashboard');
    } else if (act === 'sync') {
      void fetchActive();
      if ((!unsub || fromCache) && !connecting) void startLiveListener();
    }
    else if (act === 'sound') toggleSound();
    else if (act === 'exit') exit();
    else if (act === 'menu') openMenu(t);
    else if (act === 'history') {
      showCompleted = !showCompleted;
      publish();
      if (showCompleted && (!isLive || fromCache)) void fetchActive(false);
    } else if (act === 'clear') {
      clearTimeout(searchTimer);
      query = '';
      ctl.querySelector<HTMLInputElement>('[data-search]')!.value = '';
      syncControls();
      renderBoard();
    } else if (act === 'retry') {
      void fetchActive();
      if ((!unsub || fromCache) && !connecting) void startLiveListener();
    }
    else if (act === 'signin') void logout();
    else if (t.dataset.filter) {
      typeFilter = t.dataset.filter as TypeFilter;
      syncControls();
      renderBoard();
    } else if (t.dataset.tab) {
      selectTab(Number(t.dataset.tab), true);
    } else if (t.dataset.check) {
      const k = t.dataset.check;
      const next = !checked.has(k);
      if (next) checked.add(k);
      else checked.delete(k);
      t.classList.toggle('is-done', next);
      t.setAttribute('aria-pressed', String(next));
      const box = t.querySelector<HTMLElement>('.kitem__box');
      if (box) box.innerHTML = next ? icon('check') : '';
    } else if (t.dataset.status && t.dataset.id !== undefined) void updateStatus(t.dataset.id, t.dataset.status);
    else if (t.dataset.fee !== undefined) {
      const o = byId(t.dataset.fee);
      if (o) void editFees(o);
    } else if (t.dataset.cancel !== undefined) {
      const o = byId(t.dataset.cancel);
      confirmCancel(t.dataset.cancel, String(o?.orderNumber ?? t.dataset.cancel));
    } else if (t.dataset.ticket !== undefined) {
      const o = byId(t.dataset.ticket);
      if (o) ticket(o);
    } else if (t.dataset.copy !== undefined) {
      const o = byId(t.dataset.copy);
      if (o) {
        if (!navigator.clipboard?.writeText) {
          staffSnack('Clipboard unavailable', ERROR);
        } else {
          void navigator.clipboard.writeText(dispatchNote(o)).then(
            () => staffSnack('Delivery dispatch note copied to clipboard', SUCCESS),
            () => staffSnack('Could not copy dispatch note', ERROR),
          );
        }
      }
    }
  };
  root.addEventListener('click', onRootClick);

  const onRootKeydown = (event: KeyboardEvent) => {
    const tabButton = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-tab]');
    if (!tabButton || layout !== 'tabs') return;
    let next = Number(tabButton.dataset.tab);
    if (event.key === 'ArrowRight') next = (next + 1) % COLUMNS.length;
    else if (event.key === 'ArrowLeft') next = (next - 1 + COLUMNS.length) % COLUMNS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = COLUMNS.length - 1;
    else return;
    event.preventDefault();
    selectTab(next, true);
    board.querySelector<HTMLButtonElement>(`[data-tab="${next}"]`)?.focus();
  };
  root.addEventListener('keydown', onRootKeydown);

  ctl.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    if (!t.matches('[data-search]')) return;
    query = t.value;
    syncControls();
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      if (!disposed) renderBoard();
    }, 150);
  });

  function refreshElapsedTimes() {
    for (const cardEl of board.querySelectorAll<HTMLElement>('[data-card-id]')) {
      const id = cardEl.dataset.cardId;
      const o = id ? byId(id) : undefined;
      if (!o) continue;
      const ts = o.timestamp ?? '';
      const delayed = isDelayed(o, now);
      // Patch the one card whose age changed instead of re-serialising every
      // column: on a tablet this tick runs every 30 s for the whole shift.
      cardEl.classList.toggle('is-delayed', delayed);
      const ageEl = cardEl.querySelector<HTMLElement>('[data-age]');
      const textEl = cardEl.querySelector<HTMLElement>('[data-age-text]');
      if (!ageEl || !textEl) continue;
      const elapsed = formatElapsed(ts, now);
      ageEl.style.color = delayed ? INK : elapsedColor(ts, now);
      ageEl.classList.toggle('is-delayed', delayed);
      const glyphEl = ageEl.querySelector<HTMLElement>('.icon');
      if (glyphEl) glyphEl.textContent = glyph(delayed ? 'warning_amber_rounded' : 'access_time_rounded');
      textEl.textContent = delayed ? `DELAYED (${elapsed})` : elapsed;
    }
  }

  const onVisibilityChange = () => {
    if (disposed) return;
    if (document.hidden) {
      hiddenAt = Date.now();
      return;
    }
    const hiddenMs = hiddenAt > 0 ? Math.max(0, Date.now() - hiddenAt) : 0;
    hiddenAt = 0;
    now = Date.now();
    refreshElapsedTimes();
    acquireWakeLock();
    if (!isOffline && getStaff()) {
      if (!isLive || fromCache) void fetchActive(true);
      if (shouldReconnectOnVisible({ isOffline, isLive, fromCache, connecting, hiddenMs })) {
        void startLiveListener();
      }
    }
  };
  const onOnline = () => {
    isOffline = false;
    if (disposed) return;
    renderBar();
    renderBanner();
    if ((!isLive || fromCache) && getStaff()) {
      void fetchActive(true);
      if (!connecting) void startLiveListener();
    }
  };
  const onOffline = () => {
    isOffline = true;
    connecting = false;
    clearTimeout(initialFallbackTimer);
    initialFallbackTimer = 0;
    clearTimeout(cacheFallbackTimer);
    cacheFallbackTimer = 0;
    if (disposed) return;
    renderBar();
    renderBanner();
  };
  const onFirstGesture = () => {
    unlockAudio();
    document.removeEventListener('pointerdown', onFirstGesture);
    document.removeEventListener('keydown', onFirstGesture);
  };
  document.addEventListener('pointerdown', onFirstGesture, { passive: true });
  document.addEventListener('keydown', onFirstGesture, { passive: true });
  document.addEventListener('visibilitychange', onVisibilityChange);
  addEventListener('online', onOnline);
  addEventListener('offline', onOffline);
  const onLayout = () => {
    layout = null;
    renderBoard();
  };
  wideMq.addEventListener('change', onLayout);
  detachBackgroundListeners = () => {
    document.removeEventListener('pointerdown', onFirstGesture);
    document.removeEventListener('keydown', onFirstGesture);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    removeEventListener('online', onOnline);
    removeEventListener('offline', onOffline);
    wideMq.removeEventListener('change', onLayout);
  };
  clock = window.setInterval(() => {
    if (document.hidden) return;
    now = Date.now();
    refreshElapsedTimes();
  }, 30_000);

  renderControls();
  renderAll();
  acquireWakeLock();
  const cached = peekCache<KdsOrder[]>('kds-board');
  if (cached?.length) {
    polled = cached;
    polledFresh = false;
    publish();
  }
  void startFeeds();

  return () => {
    disposed = true;
    writeCache('kds-board', orders);
    unbindNav();
    stopBackgroundActivity();
    root.removeEventListener('click', onRootClick);
    root.removeEventListener('keydown', onRootKeydown);
  };
}
