// The live kitchen board. Feed state lives in kds-feed.ts; this module owns
// the DOM board, print/cancel dialogs, wake lock, and audio chime.
import { cart } from '../kiosk/cart.ts';
import { closeFeeSheet, openFeeSheet } from '../kiosk/fee-sheet.ts';
import { peso, sameFeeList, type OrderFee } from '../kiosk/fees.ts';
import { firebaseDb } from '../kiosk/firebase.ts';
import { glyph, type IconName } from '../kiosk/icons.ts';
import { applyRadioTabindex, wireRadioGroup } from '../kiosk/radio-group.ts';
import { staffCall } from './call.ts';
import { playOrderChime, setSound, soundEnabled, unlockAudio } from './chime.ts';
import {
  KDS_LIMIT,
  kdsLiveQueryFields,
  dispatchNote,
  elapsedColor,
  feesOf,
  filterOrders,
  formatElapsed,
  isClosedKdsStatus,
  isDelayed,
  itemsTotalOf,
  kdsOrderFromDoc,
  kdsTabTitle,
  pesoText,
  orderTimeOf,
  qtyOf,
  type KdsOrder,
  type TypeFilter,
} from './kds-data.ts';
import { createKdsFeed, KDS_POLL_MS, type KdsFeedSnapshot } from './kds-feed.ts';
import { pruneKdsCardCache, renderKdsColumnCards, type KdsCardCache, type KdsColumnDef, type KdsColumnStatus, type KdsRenderedCard } from './kds-view.ts';
import { logout, type Staff } from './session.ts';
import { bindStaffNav, staffNav } from './nav.ts';
import { ERROR, INK, INK_SOFT, PLATE, SUCCESS, cameFromApp, esc, go, icon, showDialog, staffSnack } from './ui.ts';

const CANCEL_REASONS = ['Item Out of Stock', 'Customer Requested Cancellation', 'Duplicate / Test Order', 'Store Closing / Capacity'];

const COLUMNS: KdsColumnDef[] = [
  { status: 'Pending', title: '1. PENDING QUEUE', tab: 'PENDING', icon: 'hourglass_top_outlined', cls: 'pending', tone: 'plate', empty: 'No orders in queue.', emptyIcon: 'hourglass_empty_outlined' },
  { status: 'Preparing', title: '2. PREPARING NOW', tab: 'COOKING', icon: 'outdoor_grill_outlined', cls: 'preparing', tone: 'card', empty: 'Grill & fryer are clear.', emptyIcon: 'outdoor_grill_outlined' },
  { status: 'Ready', title: '3. READY FOR PICKUP / RIDER', tab: 'READY', icon: 'done_all_rounded', cls: 'ready', tone: 'green', empty: 'No orders ready for pickup.', emptyIcon: 'check_circle_outline_rounded' },
  { status: 'Completed', title: '4. DONE / HISTORY', tab: 'DONE', icon: 'history_rounded', cls: 'done', tone: 'rule', empty: 'No completed orders yet.', emptyIcon: 'check_circle_outline_rounded' },
];

export function mountKds(root: HTMLElement, getStaff: () => Staff | null): () => void {
  let typeFilter: TypeFilter = 'ALL';
  let query = '';
  let showCompleted = false;
  let now = Date.now();
  let knownPending = new Set<string>();
  let initialDone = false;
  let tab = 0;
  const checked = new Set<string>();
  const updating = new Set<string>();
  let searchTimer = 0;
  let scrollTarget: number | null = null;
  let scrollUnlockTimer = 0;
  let clock = 0;
  let wakeLock: { release: () => Promise<void> } | null = null;
  const baseTitle = document.title || 'Luna Live Operations';
  let detachBackgroundListeners: (() => void) | null = null;
  let activePrintCleanup: (() => void) | null = null;
  // Markup last written to the header and banner; an unchanged feed must not
  // re-create those buttons (it drops focus and eats taps meant for them).
  let barHtml: string | null = null;
  let bannerHtml: string | null = null;
  let lastOrdersVersion = 0;
  let disposed = false;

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

  function acquireWakeLock() {
    if (disposed || snap.authHalted || document.hidden || wakeLock) return;
    const wl = (navigator as Navigator & { wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void>; addEventListener?: (t: string, fn: () => void) => void }> } }).wakeLock;
    if (!wl?.request) return;
    void wl.request('screen').then(
      (sentinel) => {
        if (disposed || snap.authHalted || document.hidden) {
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

  function stopUiActivity() {
    clearTimeout(searchTimer);
    searchTimer = 0;
    clearScrollLock();
    clearInterval(clock);
    clock = 0;
    releaseWakeLock();
    detachBackgroundListeners?.();
    detachBackgroundListeners = null;
    activePrintCleanup?.();
    activePrintCleanup = null;
    document.title = baseTitle;
  }

  const feed = createKdsFeed({
    isSignedIn: () => Boolean(getStaff()),
    initialOffline: typeof navigator !== 'undefined' && navigator.onLine === false,
    initialHidden: document.hidden,
    onHalt: stopUiActivity,
    listen: async (onEvent, onError) => {
      const [db, fs] = await Promise.all([firebaseDb(), import('firebase/firestore')]);
      // History off: status-filtered window (Pending tickets can never be
      // evicted by newer completed ones; needs the F1 composite index).
      // History on: all statuses in the lookback. The feed restarts this
      // listener on toggle, so `showCompleted` here is always current at
      // registration time.
      const fields = kdsLiveQueryFields(showCompleted);
      const clauses: Parameters<typeof fs.query>[2][] = [
        fs.where('ts', '>=', fs.Timestamp.fromMillis(Date.now() - fields.lookbackMs)),
      ];
      if (fields.statuses) clauses.push(fs.where('status', 'in', [...fields.statuses]));
      clauses.push(fs.orderBy('ts', 'desc'), fs.limit(fields.limit));
      const q = fs.query(fs.collection(db, 'kds_orders'), ...clauses);
      const toDate = (ts: unknown) => (ts instanceof fs.Timestamp ? ts.toDate() : null);
      return fs.onSnapshot(
        q,
        { includeMetadataChanges: true },
        (firestoreSnap) => {
          const hasDocChanges = typeof firestoreSnap.docChanges === 'function'
            ? firestoreSnap.docChanges().length > 0
            : undefined;
          onEvent({
            // The 201st doc is a truncation sentinel only: count it, never render it.
            orders: firestoreSnap.docs.slice(0, KDS_LIMIT).map((d) => kdsOrderFromDoc(d.id, d.data(), toDate)),
            fromCache: firestoreSnap.metadata.fromCache,
            docCount: firestoreSnap.docs.length,
            ...(hasDocChanges !== undefined ? { hasDocChanges } : {}),
          });
        },
        (err) => onError(err as { code?: unknown }),
      );
    },
  });

  let snap: KdsFeedSnapshot = feed.getSnapshot();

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

  feed.subscribe((nextSnap) => {
    const prevOrdersVersion = lastOrdersVersion;
    const prevAuthHalted = snap.authHalted;
    snap = nextSnap;
    if (nextSnap.ordersVersion !== prevOrdersVersion) {
      lastOrdersVersion = nextSnap.ordersVersion;
      const activeIds = new Set(nextSnap.allOrders.map((o) => String(o.id ?? '')));
      for (const key of checked) {
        const sep = key.lastIndexOf('_');
        const orderId = sep > 0 ? key.slice(0, sep) : key;
        if (!activeIds.has(orderId)) checked.delete(key);
      }
      checkNewOrders(nextSnap.orders);
      renderAll();
      return;
    }
    if (nextSnap.authHalted !== prevAuthHalted) {
      renderAll();
      return;
    }
    renderBar();
    renderBanner();
  });

  async function updateStatus(orderId: string, status: string, cancellationReason?: string) {
    if (disposed || snap.authHalted || updating.has(orderId)) return;
    updating.add(orderId);
    renderBoard();
    try {
      // 150s, outliving the 120s server timeout like the sibling KDS
      // fetch/poll: a cold instance can take longer than a short client
      // deadline, which would report failure for a status write that landed.
      const res = await staffCall<{ success?: boolean; message?: string; changed?: boolean }>(
        'updateOrderStatus',
        {
          orderId,
          status,
          ...(cancellationReason ? { cancellationReason } : {}),
        },
        { timeoutSecs: 150, logoutOnAuth: false, offline: 'Failed to update status. Connection error.' },
      );
      if (disposed) return;
      if (!res.ok) {
        if (res.kind === 'auth') {
          updating.delete(orderId);
          const msg = 'Staff session expired. Sign in again to update orders.';
          feed.haltAuth(msg);
          staffSnack(msg, ERROR);
          return;
        }
        staffSnack(res.message, ERROR);
        return;
      }
      const data = res.data;
      if (data.success === true) {
        if (data.changed === false) staffSnack(`Order already ${status}`, INK_SOFT);
        else staffSnack(`Order updated: ${status}`, SUCCESS);
        if (!snap.isLive || snap.fromCache || snap.truncated || data.changed === false) await feed.sync({ silent: true, force: true });
      } else {
        staffSnack(`Error: ${data.message}`, ERROR);
      }
    } finally {
      updating.delete(orderId);
      if (!disposed && !snap.authHalted) renderBoard();
    }
  }

  /** Opens the fee sheet for one order and saves what staff leave in it. */
  async function editFees(o: KdsOrder) {
    const orderId = String(o.id ?? '');
    if (!orderId || disposed || snap.authHalted || updating.has(orderId)) return;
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
    if (disposed || snap.authHalted || updating.has(orderId)) return;
    updating.add(orderId);
    renderBoard();
    try {
      // 150s like the status sibling above: outlives the 120s server
      // timeout so a fee save that lands server-side is not reported failed
      // on a cold instance.
      const res = await staffCall<{ success?: boolean; message?: string; changed?: boolean; totalAmount?: number }>(
        'updateOrderFees',
        {
          orderId,
          fees: fees.map((f) => ({ label: f.label, amount: f.amount })),
        },
        { timeoutSecs: 150, logoutOnAuth: false, offline: 'Failed to save fees. Connection error.' },
      );
      if (disposed) return;
      if (!res.ok) {
        if (res.kind === 'auth') {
          updating.delete(orderId);
          const msg = 'Staff session expired. Sign in again to change fees.';
          feed.haltAuth(msg);
          staffSnack(msg, ERROR);
          return;
        }
        staffSnack(res.message, ERROR);
        return;
      }
      const data = res.data;
      if (data.success === true) {
        staffSnack(
          fees.length ? `Fees saved · new total ${peso(data.totalAmount ?? 0)}` : 'Fees cleared',
          SUCCESS,
        );
        if (!snap.isLive || snap.fromCache || snap.truncated || data.changed === false) await feed.sync({ silent: true, force: true });
      } else {
        staffSnack(`Error: ${data.message}`, ERROR);
      }
    } finally {
      updating.delete(orderId);
      if (!disposed && !snap.authHalted) renderBoard();
    }
  }

  /**
   * Recovery for a Telegram alert that failed permanently: the trigger drops
   * those without retrying, so staff re-arm the send from the card. The
   * callable is staff-only and force-retries permanent failures; an alert
   * that already reached Telegram answers alreadySent and nothing re-sends.
   */
  async function retryAlert(o: KdsOrder) {
    const orderId = String(o.id ?? '');
    if (!orderId || disposed || snap.authHalted || updating.has(orderId)) return;
    updating.add(orderId);
    renderBoard();
    try {
      const res = await staffCall<{ success?: boolean; alreadySent?: boolean; inFlight?: boolean }>(
        'sendOrderNotification',
        { orderDocId: orderId, orderNumber: String(o.orderNumber ?? orderId) },
        // Outlive the server callable's 120s timeout: a split Telegram
        // delivery can legitimately take ~86s worst-case, and a short
        // client-side deadline would report failure for a send that still
        // lands (the card stays disabled via `updating` meanwhile).
        { logoutOnAuth: false, offline: 'Failed to retry the alert. Connection error.', timeoutSecs: 150 },
      );
      if (disposed) return;
      if (!res.ok) {
        if (res.kind === 'auth') {
          updating.delete(orderId);
          const msg = 'Staff session expired. Sign in again to retry alerts.';
          feed.haltAuth(msg);
          staffSnack(msg, ERROR);
          return;
        }
        staffSnack(res.message, ERROR);
        return;
      }
      const data = res.data;
      if (data.success === true) {
        staffSnack(
          data.inFlight
            ? 'Telegram alert is already sending'
            : data.alreadySent
              ? 'Telegram alert already sent'
              : 'Telegram alert sent',
          data.inFlight || data.alreadySent ? INK_SOFT : SUCCESS,
        );
      } else {
        staffSnack('Could not retry the Telegram alert', ERROR);
      }
    } finally {
      updating.delete(orderId);
      if (!disposed && !snap.authHalted) renderBoard();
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
    if (snap.mode === 'offline') return { color: ERROR, short: 'Offline', long: 'Offline (cached)', label: 'Connection offline, showing cached orders' };
    if (snap.mode === 'cached') return { color: '#B45309', short: 'Cached', long: 'Reconnecting (cached)', label: 'Reconnecting to live orders, showing cached data' };
    if (snap.mode === 'live') return { color: SUCCESS, short: 'Live', long: 'Live', label: 'Orders update live' };
    if (snap.mode === 'connecting') return { color: INK_SOFT, short: 'Connecting', long: 'Connecting…', label: 'Connecting to live orders' };
    const pollSeconds = Math.round((snap.pollMs ?? KDS_POLL_MS) / 1000);
    return {
      color: '#B45309',
      short: `${pollSeconds}s`,
      long: `Auto-sync every ${pollSeconds}s`,
      label: `Live updates unavailable, refreshing every ${pollSeconds} seconds`,
    };
  }

  function renderBar() {
    const staff = getStaff();
    const feedInfo = feedState();
    const admin = staff?.isAdmin ?? false;
    const spin = '<span class="kbar__spin" aria-hidden="true"></span>';
    const sync = `<button type="button" class="kbar__ib kbar__ib--sync" data-act="sync" title="Sync Orders Now" aria-label="Sync Orders Now"${snap.loading || snap.authHalted ? ' disabled' : ''}>${snap.loading ? spin : icon('sync_rounded')}</button>`;
    const html = `
  ${back ? `<button type="button" class="kbar__back" data-act="back" aria-label="Back" title="Back">${icon('arrow_back')}</button>` : ''}
  <div class="kbar__title${back ? '' : ' kbar__title--solo'}">
    <span class="kbar__logo"><picture><source srcset="/img/luna-logo-240.avif" type="image/avif"><img src="/kiosk/images/luna_logo.webp" alt="" width="24" height="28" decoding="async"></picture></span>
    <div class="kbar__text">
      <h1 class="kbar__name"><span class="kbar__long">LUNA LIVE OPERATIONS</span><span class="kbar__short">LIVE KDS</span></h1>
      <div class="kbar__status">
        <span class="kbar__dot${snap.mode === 'live' ? ' is-live' : ''}" style="background:${feedInfo.color}"></span>
        <span class="kbar__feed mb" role="status" aria-label="${esc(feedInfo.label)}"><span class="kbar__long" aria-hidden="true">Purok 5 Kiosk · ${esc(feedInfo.long)}</span><span class="kbar__short">${esc(feedInfo.short)}</span></span>
        <span class="kbar__role${admin ? ' kbar__role--admin' : ''}">${admin ? 'ADMIN' : 'STAFF'}</span>
      </div>
    </div>
  </div>
  <div class="kbar__actions kbar__actions--wide">
    <button type="button" class="kbar__ib${soundEnabled ? '' : ' is-off'}" data-act="sound" title="${soundEnabled ? 'Audio Alerts: ON (Tap to Mute)' : 'Audio Alerts: MUTED (Tap to Enable)'}" aria-label="${soundEnabled ? 'Mute audio alerts' : 'Enable audio alerts'}" aria-pressed="${soundEnabled}">${icon(soundEnabled ? 'volume_up_rounded' : 'volume_off_rounded')}</button>
    ${sync}
    <a class="kbar__pos" href="/kiosk/menu/">${icon('point_of_sale_outlined')}<span>POS WALK-IN</span></a>
    <button type="button" class="kbar__ib kbar__ib--exit" data-act="exit" title="Exit Staff Portal" aria-label="Exit Staff Portal">${icon('logout_rounded')}</button>
  </div>
  <div class="kbar__actions kbar__actions--narrow">
    ${sync}
    <a class="kbar__pos" href="/kiosk/menu/">${icon('point_of_sale_outlined')}<span>POS</span></a>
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
    if (snap.error !== null) {
      const auth = snap.authHalted;
      html = `
  <div class="kerr" role="alert">${icon('warning_amber_rounded')}<span class="kerr__text">${esc(snap.error)}</span>
    ${auth ? '<button type="button" class="kerr__btn kerr__btn--auth" data-act="signin">SIGN IN</button>' : ''}
    ${snap.authHalted ? '' : '<button type="button" class="kerr__btn" data-act="retry">RETRY</button>'}
  </div>`;
    } else if (snap.mode === 'offline' || snap.mode === 'cached') {
      const msg = snap.mode === 'offline'
        ? 'Connection offline — showing cached orders. New orders will sync when back online.'
        : 'Reconnecting to live feed — showing cached orders.';
      html = `
  <div class="kerr kerr--warn" role="status">${icon('warning_amber_rounded')}<span class="kerr__text">${esc(msg)}</span>
    <button type="button" class="kerr__btn" data-act="retry">SYNC</button>
  </div>`;
    } else if (snap.truncated) {
      html = `
  <div class="kerr kerr--warn" role="status">${icon('warning_amber_rounded')}<span class="kerr__text">Partial board — the order scan stopped after ${snap.scanned} orders, so older active orders may be missing.</span>
    <button type="button" class="kerr__btn" data-act="retry">SYNC</button>
  </div>`;
    }
    if (html === bannerHtml) return;
    bannerHtml = html;
    banner.innerHTML = html;
  }

  // Card HTML is the board's hot path on every publish; reuse the previous
  // render for orders whose signature (and minute bucket) is unchanged.
  const cardCache: KdsCardCache = new Map();

  function buckets() {
    const filtered = filterOrders(snap.orders, typeFilter, query);
    return {
      Pending: filtered.filter((o) => o.status === 'Pending'),
      Preparing: filtered.filter((o) => o.status === 'Preparing'),
      Ready: filtered.filter((o) => o.status === 'Ready'),
      Completed: filtered.filter((o) => isClosedKdsStatus(o.status)),
    } satisfies Record<KdsColumnStatus, KdsOrder[]>;
  }

  const badge = (n: number, tone: string) => `<span class="kbadge kbadge--${tone}">${n}</span>`;

  let layout: 'wide' | 'tabs' | null = null;
  let layoutCols = 0;
  // Per-column mounted card state for keyed patching: card id -> last HTML
  // written, and the mounted id order. Cleared whenever the board shell is
  // rebuilt (layout flip / column count change).
  const mountedCardHtml = new Map<string, Map<string, string>>();
  const mountedCardOrder = new Map<string, string[]>();
  const cardTemplate = document.createElement('template');

  /** Keyed patching needs unique non-empty ids; anything else falls back to a full rebuild. */
  function hasUnkeyableCards(cards: readonly KdsRenderedCard[]): boolean {
    const seen = new Set<string>();
    for (const card of cards) {
      if (!card.id || seen.has(card.id)) return true;
      seen.add(card.id);
    }
    return false;
  }

  function columnUnchanged(col: KdsColumnDef, rendered: { emptyHtml: string; cards: KdsRenderedCard[] }, listEl: HTMLElement): boolean {
    // Orders without an id (or duplicate ids) cannot be keyed; always rebuild
    // so the fallback path in patchColumnList stays in charge.
    if (hasUnkeyableCards(rendered.cards)) return false;
    const prevIds = mountedCardOrder.get(col.status) ?? [];
    const prevHtml = mountedCardHtml.get(col.status);
    if (rendered.cards.length === 0) {
      return prevIds.length === 0 && (!prevHtml || prevHtml.size === 0) && Boolean(listEl.querySelector(':scope > .kempty'));
    }
    if (rendered.cards.length !== prevIds.length || !prevHtml) return false;
    for (let i = 0; i < rendered.cards.length; i += 1) {
      const card = rendered.cards[i]!;
      if (card.id !== prevIds[i] || prevHtml.get(card.id) !== card.html) return false;
    }
    return true;
  }

  function patchColumnList(listEl: HTMLElement, col: KdsColumnDef, rendered: { emptyHtml: string; cards: KdsRenderedCard[] }): void {
    const { emptyHtml, cards } = rendered;
    const prevHtml = mountedCardHtml.get(col.status) ?? new Map<string, string>();
    const prevIds = mountedCardOrder.get(col.status) ?? [];
    if (cards.length === 0) {
      if (prevIds.length > 0 || !listEl.querySelector(':scope > .kempty')) {
        listEl.innerHTML = emptyHtml;
      }
      mountedCardHtml.set(col.status, new Map());
      mountedCardOrder.set(col.status, []);
      return;
    }
    // Orders without an id (or duplicate ids) cannot be keyed; fall back to
    // the full rebuild.
    if (hasUnkeyableCards(cards)) {
      listEl.innerHTML = `<div class="klist">${cards.map((c) => c.html).join('')}</div>`;
      mountedCardHtml.set(col.status, new Map(cards.map((c) => [c.id, c.html])));
      mountedCardOrder.set(col.status, cards.map((c) => c.id));
      return;
    }
    let list = listEl.querySelector<HTMLElement>(':scope > .klist');
    if (!list) {
      listEl.innerHTML = '';
      list = document.createElement('div');
      list.className = 'klist';
      listEl.appendChild(list);
    }
    const existing = new Map<string, HTMLElement>();
    for (const el of list.querySelectorAll<HTMLElement>(':scope > [data-card-id]')) {
      const id = el.dataset.cardId ?? '';
      if (id) existing.set(id, el);
    }
    const nextIds = cards.map((c) => c.id);
    const nextSet = new Set(nextIds);
    for (const [id, el] of existing) {
      if (!nextSet.has(id)) {
        el.remove();
        existing.delete(id);
      }
    }
    let fallback = false;
    for (const card of cards) {
      let el = existing.get(card.id);
      if (!el || prevHtml.get(card.id) !== card.html) {
        cardTemplate.innerHTML = card.html;
        const fresh = cardTemplate.content.firstElementChild as HTMLElement | null;
        if (!fresh) {
          fallback = true;
          break;
        }
        if (el) el.replaceWith(fresh);
        else list.appendChild(fresh);
        existing.set(card.id, fresh);
        el = fresh;
      }
    }
    if (fallback) {
      listEl.innerHTML = `<div class="klist">${cards.map((c) => c.html).join('')}</div>`;
      mountedCardHtml.set(col.status, new Map(cards.map((c) => [c.id, c.html])));
      mountedCardOrder.set(col.status, nextIds);
      return;
    }
    // Keep DOM order in step with the column order without touching cards
    // that are already in place (moving a focused node would drop focus).
    for (let i = 0; i < nextIds.length; i += 1) {
      const el = existing.get(nextIds[i]!);
      if (!el) continue;
      const current = list.children[i];
      if (current !== el) list.insertBefore(el, current ?? null);
    }
    mountedCardHtml.set(col.status, new Map(cards.map((c) => [c.id, c.html])));
    mountedCardOrder.set(col.status, nextIds);
  }
  // Tab badge HTML last written, per index: an unchanged count must not
  // rewrite the badge on every 30s tick + publish (the column lists below
  // already skip unchanged cards via mountedCardHtml).
  const lastBadgeHtml = new Map<number, string>();
  // Focus a wholesale board rebuild (wide↔tabs flip, incl. the Completed
  // toggle) destroys: remember the card + control so it can be restored after
  // the new markup lands, instead of dropping a keyboard staffer to <body>.
  // `checkKey` carries the focused item button's data-check value: [data-check]
  // is multi-instance per card (one button per item), so restoring by mere
  // presence would land on the first item and a following Space would toggle
  // the wrong one.
  let pendingFocusRestore: { cardId: string; selector: string; checkKey: string | undefined } | null = null;

  function captureBoardFocus(): void {
    pendingFocusRestore = null;
    const active = document.activeElement;
    // instanceof against the realm's HTMLElement (not a bare global) so a
    // swapped-in test window still resolves; a non-element focus target
    // (body) simply captures nothing.
    if (!active || active === document.body || !board.contains(active)) return;
    const card = active.closest<HTMLElement>('[data-card-id]');
    if (!card?.dataset.cardId) return;
    // Identify the focused control within its card so the same button (not
    // just the card) regains focus after the rebuild.
    const checkKey = active.getAttribute?.('data-check') ?? undefined;
    const control =
      active.matches('[data-status]') ? '[data-status]'
      : active.matches('[data-check]') ? '[data-check]'
      : active.matches('[data-ticket]') ? '[data-ticket]'
      : active.matches('[data-copy]') ? '[data-copy]'
      : active.matches('[data-retry-alert]') ? '[data-retry-alert]'
      : active.matches('[data-fee]') ? '[data-fee]'
      : active.matches('[data-cancel]') ? '[data-cancel]'
      : active.matches('a.kcard__phone') ? 'a.kcard__phone'
      : active.matches('a.kcard__map') ? 'a.kcard__map'
      : null;
    if (control) pendingFocusRestore = { cardId: card.dataset.cardId, selector: control, checkKey };
  }

  function restoreBoardFocus(): void {
    const restore = pendingFocusRestore;
    pendingFocusRestore = null;
    if (!restore) return;
    // Find the card by dataset, not an escaped attribute selector: CSS.escape
    // is a window global some test harnesses (and older WebViews) lack.
    const card = [...board.querySelectorAll<HTMLElement>('[data-card-id]')]
      .find((el) => el.dataset.cardId === restore.cardId);
    if (!card) return;
    const target = restore.checkKey
      ? [...card.querySelectorAll<HTMLElement>('[data-check]')]
          .find((el) => el.getAttribute('data-check') === restore.checkKey)
      : card.querySelector<HTMLElement>(restore.selector);
    if (!target || target === document.activeElement || target.matches?.(':disabled')) return;
    target.focus({ preventScroll: true });
  }

  function renderBoard() {
    pruneKdsCardCache(cardCache, snap.allOrders);
    const b = buckets();
    // Capture once before any DOM work: keyed patching can replace or move
    // the focused card, and a layout rebuild replaces the whole shell.
    captureBoardFocus();
    if (wideMq.matches) {
      const cols = COLUMNS.filter((c) => c.status !== 'Completed' || showCompleted);
      if (layout !== 'wide' || layoutCols !== cols.length) {
        layout = 'wide';
        layoutCols = cols.length;
        lastBadgeHtml.clear();
        mountedCardHtml.clear();
        mountedCardOrder.clear();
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
        const rendered = renderKdsColumnCards(c, b[c.status], { now, checked, updating, authHalted: snap.authHalted, cardSignatures: snap.cardSignatures }, cardCache);
        if (!columnUnchanged(c, rendered, listEl)) {
          const prevScroll = listEl.scrollTop;
          patchColumnList(listEl, c, rendered);
          listEl.scrollTop = prevScroll;
        }
      }
      restoreBoardFocus();
      return;
    }
    if (layout !== 'tabs') {
      layout = 'tabs';
      clearScrollLock();
      lastBadgeHtml.clear();
      mountedCardHtml.clear();
      mountedCardOrder.clear();
      board.className = 'kboard kboard--tabs';
      board.innerHTML = `
<div class="ktabs" role="tablist">${COLUMNS.map((c, i) => `<button type="button" class="ktab" role="tab" id="ktab-${i}" aria-controls="kpane-${i}" data-tab="${i}"><span class="ktab__in"><span>${c.tab}</span><span data-tabcount="${i}"></span></span></button>`).join('')}</div>
<div class="kpanes" data-panes>${COLUMNS.map((c, i) => `<div class="kpane" role="tabpanel" tabindex="0" id="kpane-${i}" aria-labelledby="ktab-${i}" data-list="${c.status}"></div>`).join('')}</div>`;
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
      const badgeHtml = badge(b[c.status].length, c.tone);
      if (lastBadgeHtml.get(i) !== badgeHtml) {
        board.querySelector(`[data-tabcount="${i}"]`)!.innerHTML = badgeHtml;
        lastBadgeHtml.set(i, badgeHtml);
      }
      const listEl = board.querySelector<HTMLElement>(`[data-list="${c.status}"]`)!;
      const rendered = renderKdsColumnCards(c, b[c.status], { now, checked, updating, authHalted: snap.authHalted, cardSignatures: snap.cardSignatures }, cardCache);
      if (!columnUnchanged(c, rendered, listEl)) {
        const prevScroll = listEl.scrollTop;
        patchColumnList(listEl, c, rendered);
        listEl.scrollTop = prevScroll;
      }
    });
    syncTabs();
    restoreBoardFocus();
  }

  function selectTab(i: number, scroll: boolean) {
    tab = i;
    if (tab === 3 && !showCompleted) {
      showCompleted = true;
      feed.setShowCompleted(true);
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

  const byId = (id: string) => snap.orders.find((o) => String(o.id ?? '') === id);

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
      .map((f) => `<div class="kslip__fee"><span class="kslip__feename">${esc(f.label)}</span><span class="kslip__feeamt">${pesoText(f.amount)}</span></div>`)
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
  <div class="kslip__total"><span>${fees.length ? 'TOTAL' : 'FOOD TOTAL'}:</span><span class="kslip__amt">${pesoText(o.total ?? 0)} (${esc((o.paymentStatus ?? 'NOT PAID').toUpperCase())})</span></div>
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
      // Browsers that fire neither `afterprint` nor the print-media change
      // on cancel would leave the board in print-only presentation until the
      // fallback. Returning focus to the window after the synchronous
      // `window.print()` return is a reliable "dialog is gone" signal.
      const onWindowFocus = () => cleanup();
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (activePrintCleanup === cleanup) activePrintCleanup = null;
        clearTimeout(fallbackTimer);
        document.body.classList.remove('is-printing-slip');
        printHost?.remove();
        window.removeEventListener('afterprint', cleanup);
        window.removeEventListener('focus', onWindowFocus);
        printMq.removeEventListener('change', onPrintChange);
      };
      activePrintCleanup = cleanup;
      window.addEventListener('afterprint', cleanup);
      window.addEventListener('focus', onWindowFocus);
      printMq.addEventListener('change', onPrintChange);
      d.close();
      window.print();
      // `window.print()` returns once the dialog closes in engines that
      // block on it; on already-returned engines the browser is back in
      // charge and `afterprint`/focus clean up. The 60s timer remains the
      // last-resort guard for engines with neither signal.
      fallbackTimer = window.setTimeout(cleanup, 60_000);
      staffSnack('Print dialog opened', SUCCESS);
    });
  }

  function confirmCancel(id: string, num: string, paid = false) {
    let reason: string = CANCEL_REASONS[0]!;
    const d = showDialog(`
<h2 class="sdialog__title">CANCEL ORDER #${esc(num)}?</h2>
<div class="sdialog__content">
  ${paid ? '<p class="kcancel__lead mb" role="alert">This order is already PAID. Collect or refund the payment before cancelling.</p>' : ''}
  <p class="kcancel__lead mb" id="kcancel-lead">Select cancellation reason:</p>
  <div class="kcancel__list" role="radiogroup" aria-labelledby="kcancel-lead">${CANCEL_REASONS.map((r) => `<button type="button" class="kreason" role="radio" data-reason="${esc(r)}" aria-checked="${r === reason}"><span class="kreason__box"></span><span>${esc(r)}</span></button>`).join('')}</div>
</div>
<div class="sdialog__actions">
  <button type="button" class="sdialog__text" data-close>BACK</button>
  <button type="button" class="sdialog__go sdialog__go--danger" data-confirm>CONFIRM CANCEL</button>
</div>`);
    const selectReason = (idx: number) => {
      const btn = d.querySelectorAll<HTMLElement>('[data-reason]')[idx];
      const next = btn?.dataset.reason;
      if (!next) return;
      reason = next;
      d.querySelectorAll<HTMLElement>('[data-reason]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.reason === reason)));
      // Refresh the roving tabindex on the click path too (wireRadioGroup
      // only reapplies it on its own keydown path), mirroring feedback.ts's
      // selectChip — otherwise Tab re-entry lands on an unchecked radio (R1 D1).
      applyRadioTabindex(Array.from(d.querySelectorAll<HTMLElement>('[data-reason]')), idx);
    };
    // Same APG radiogroup pattern as checkout tiles / feedback chips:
    // roving tabindex + arrow/Home/End navigation (audit BUG-2).
    wireRadioGroup(d.querySelector<HTMLElement>('.kcancel__list')!, {
      itemSelector: '[data-reason]',
      checkedIndex: () => Math.max(0, CANCEL_REASONS.indexOf(reason)),
      select: selectReason,
    });
    d.addEventListener('click', (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('button');
      if (!t) return;
      if (t.dataset.reason) {
        selectReason(CANCEL_REASONS.indexOf(t.dataset.reason));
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
      feed.retry();
    }
    else if (act === 'sound') toggleSound();
    else if (act === 'exit') exit();
    else if (act === 'menu') openMenu(t);
    else if (act === 'history') {
      showCompleted = !showCompleted;
      feed.setShowCompleted(showCompleted);
    } else if (act === 'clear') {
      clearTimeout(searchTimer);
      query = '';
      ctl.querySelector<HTMLInputElement>('[data-search]')!.value = '';
      syncControls();
      renderBoard();
    } else if (act === 'retry') {
      feed.retry();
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
    else if (t.dataset.retryAlert !== undefined) {
      const o = byId(t.dataset.retryAlert);
      if (o) void retryAlert(o);
    }
    else if (t.dataset.fee !== undefined) {
      const o = byId(t.dataset.fee);
      if (o) void editFees(o);
    } else if (t.dataset.cancel !== undefined) {
      const o = byId(t.dataset.cancel);
      const paid = String(o?.paymentStatus ?? '').toUpperCase() === 'PAID';
      confirmCancel(t.dataset.cancel, String(o?.orderNumber ?? t.dataset.cancel), paid);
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
    // One index per tick instead of an O(cards × orders) find per card.
    // First occurrence wins, matching the old Array.find semantics.
    const ordersById = new Map<string, KdsOrder>();
    for (const o of snap.orders) {
      const id = String(o.id ?? '');
      if (id && !ordersById.has(id)) ordersById.set(id, o);
    }
    for (const cardEl of board.querySelectorAll<HTMLElement>('[data-card-id]')) {
      const id = cardEl.dataset.cardId;
      const o = id ? ordersById.get(id) : undefined;
      if (!o) continue;
      const ts = orderTimeOf(o);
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
    feed.setHidden(document.hidden);
    if (document.hidden) return;
    now = Date.now();
    refreshElapsedTimes();
    acquireWakeLock();
  };
  const onOnline = () => {
    if (disposed) return;
    feed.setOffline(false);
  };
  const onOffline = () => {
    if (disposed) return;
    feed.setOffline(true);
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
  void feed.open();

  return () => {
    disposed = true;
    closeFeeSheet();
    feed.dispose();
    unbindNav();
    stopUiActivity();
    root.removeEventListener('click', onRootClick);
    root.removeEventListener('keydown', onRootKeydown);
  };
}
