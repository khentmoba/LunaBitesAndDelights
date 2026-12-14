// Staff dashboard: today's numbers, the
// kitchen and walk-in shortcuts, quick actions and the latest orders.
import { cart } from '../kiosk/cart.ts';
import { $ } from '../kiosk/dom.ts';
import type { IconName } from '../kiosk/icons.ts';
import { localStamp, phtDateLabel } from '../kiosk/order.ts';
import { snack } from '../kiosk/snackbar.ts';
import { peekCache, writeCache } from './cache.ts';
import { staffCall } from './call.ts';
import { bindStaffNav, isTelegramSummaryInFlight, staffNav, triggerTelegramSummary } from './nav.ts';
import { logout, type Staff } from './session.ts';
import { diagonals, esc, ERROR, go, icon, int, showDialog, SUCCESS } from './ui.ts';
import { pesoText } from './kds-data.ts';

interface Tile {
  orderNumber: string;
  customerName: string;
  type: string;
  isWalkIn: boolean;
  total: number;
  time: string;
  status: string;
}

/** Cap on the "View all" sheet fetch; at the cap the count is a floor, not a total. */
export const DASHBOARD_SHEET_LIMIT = 50;

/** Sheet header label: never present a capped fetch as the order total. */
export function orderSheetCountLabel(count: number): string {
  return count >= DASHBOARD_SHEET_LIMIT ? `Showing latest ${DASHBOARD_SHEET_LIMIT}` : `${count} total`;
}

type DashboardPayload = {
  stats: { revenue: number; count: number; avg: number; items: number };
  orders: Tile[];
};

export interface PaymentExceptionTile {
  id: string;
  sessionId: string;
  orderDocId: string;
  referenceNumber: string;
  paidCentavos: number | null;
  expectedCentavos: number | null;
  reason: string;
  lastSeenAt: string;
}

/** One verified-payment exception as the dashboard card shows it. */
export function paymentExceptionTile(e: Record<string, unknown>): PaymentExceptionTile {
  const centavos = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const seen = new Date(String(e.lastSeenAt ?? ''));
  return {
    id: String(e.id ?? ''),
    sessionId: String(e.sessionId ?? ''),
    orderDocId: String(e.orderDocId ?? ''),
    referenceNumber: String(e.referenceNumber ?? ''),
    paidCentavos: centavos(e.paidCentavos),
    expectedCentavos: centavos(e.expectedCentavos),
    reason: String(e.reason ?? ''),
    lastSeenAt: Number.isNaN(seen.getTime()) ? '' : localStamp(seen),
  };
}

const pesoFromCentavos = (centavos: number | null): string =>
  centavos === null ? '—' : `₱${(centavos / 100).toFixed(2)}`;

/** Queue line (reason, amounts, session) for one payment exception. */
export function paymentExceptionLine(e: PaymentExceptionTile): string {
  const bits = [
    e.reason || 'unattached payment',
    `paid ${pesoFromCentavos(e.paidCentavos)}`,
    e.expectedCentavos !== null ? `expected ${pesoFromCentavos(e.expectedCentavos)}` : '',
    e.referenceNumber ? `ref ${e.referenceNumber}` : '',
    e.sessionId ? `session ${e.sessionId}` : '',
  ].filter(Boolean);
  return bits.join(' · ');
}

/**
 * Full Payments-screen shape for a dashboard-resolved tile. The dashboard
 * projection lacks `status`/`paymentId`/`source`/`expireAt`, which
 * `renderExceptionCard` needs to paint resolved (any non-RESOLVED status
 * paints as OPEN with a live resolve button). Passing the dashboard tile
 * verbatim into the RESOLVED cache therefore wrongly rendered a just-resolved
 * payment as still stuck. Exported for a behavior test.
 */
export function resolvedExceptionForCache(tile: PaymentExceptionTile): {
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
} {
  return {
    id: tile.id,
    sessionId: tile.sessionId,
    paymentId: '',
    orderDocId: tile.orderDocId,
    referenceNumber: tile.referenceNumber,
    paidCentavos: tile.paidCentavos,
    expectedCentavos: tile.expectedCentavos,
    reason: tile.reason,
    source: '',
    status: 'RESOLVED',
    lastSeenAt: tile.lastSeenAt,
    expireAt: '',
  };
}

// Date-scoped so yesterday's payload never paints as today's after midnight.
function dashboardCacheKey(): string {
  return `dashboard:${phtDateLabel(new Date())}`;
}

export function tileFrom(o: Record<string, unknown>): Tile {
  const ts = new Date(String(o.timestamp ?? ''));
  const type = String(o.type ?? 'Pickup');
  return {
    orderNumber: String(o.orderNumber ?? o.id ?? ''),
    customerName: String(o.customerName ?? 'Customer'),
    type,
    isWalkIn: String(o.type ?? '').toLowerCase().includes('walk-in') || (o.entryType === 'Staff' && !o.type),
    total: int(o.total),
    time: Number.isNaN(ts.getTime()) ? '' : localStamp(ts),
    status: String(o.status ?? 'Pending'),
  };
}

const ACTIONS: { icon: IconName; title: string; sub: string; color: string; act: string }[] = [
  { icon: 'receipt_long_rounded', title: 'Order History', sub: 'Recent orders', color: 'var(--purple)', act: 'history' },
  { icon: 'telegram_rounded', title: 'Daily Summary', sub: 'Send to Telegram', color: 'var(--info)', act: 'telegram' },
  { icon: 'menu_book_rounded', title: 'Menu Manager', sub: 'Stock & live prices', color: 'var(--success)', act: 'menu' },
  { icon: 'leaderboard_rounded', title: 'Lifetime Sales', sub: 'History & best sellers', color: 'var(--pink-ink)', act: 'lifetime' },
  { icon: 'pin_rounded', title: 'Change PIN', sub: 'Set a new quick sign-in PIN', color: 'var(--warning)', act: 'pin' },
];

export function orderTile(o: Tile): string {
  const type = o.isWalkIn ? 'Walk-In' : o.type;
  const ico: IconName = o.isWalkIn || type === 'Others' ? 'receipt_long_outlined' : type === 'Pickup' ? 'storefront_outlined' : 'delivery_dining_outlined';
  const color = o.isWalkIn ? 'var(--success)' : type === 'Pickup' ? 'var(--warning)' : type === 'Others' ? 'var(--pink-ink)' : 'var(--info)';
  return `<article class="otile" style="--c:${color}">
  <span class="otile__icon">${icon(ico)}</span>
  <div class="otile__main">
    <div class="otile__head"><span class="otile__num">${esc(o.orderNumber)}</span><span class="otile__type">${esc(type)}</span>${o.status === 'Cancelled' ? '<span class="otile__status">Cancelled</span>' : ''}</div>
    <p class="otile__meta">${esc(o.customerName)}  ·  ${esc(o.time)}</p>
  </div>
  <span class="otile__total">${pesoText(o.total)}</span>
</article>`;
}

export function mountDashboard(root: HTMLElement, getStaff: () => Staff | null): () => void {
  let loading = false;
  let sheetLoading = false;
  let error: string | null = null;
  let errorIsAuth = false;
  let stats: DashboardPayload['stats'] = { revenue: 0, count: 0, avg: 0, items: 0 };
  let orders: Tile[] = [];
  let hasCachedData = false;
  let allOrders: Tile[] | null = null;
  let lastRenderSig = '';
  let disposed = false;
  let fetchSeq = 0;
  let exceptions: PaymentExceptionTile[] = [];
  let exceptionsError: string | null = null;
  let exceptionsLoading = false;
  // Monotonic sequence for loadExceptions (audit 2026-12-13): without it an
  // older in-flight response can paint over a newer one, and a second
  // fetchData() completion calls loadExceptions() while the first is still
  // running and silently no-ops. Mirrors fetchData's fetchSeq guard.
  let exceptionsSeq = 0;
  let resolvingId: string | null = null;

  root.innerHTML = `<div class="staff-shell">${staffNav('dashboard', getStaff())}<main class="dash" data-dash></main></div>`;
  const unbindNav = bindStaffNav(root, getStaff);
  const el = $('[data-dash]', root);

  async function fetchData() {
    if (!getStaff()) return;
    const seq = ++fetchSeq;
    loading = !hasCachedData;
    error = null;
    errorIsAuth = false;
    allOrders = null;
    render();
    const offlineMsg = 'Error connecting to server. Tap RETRY to sync.';
    const [analyticsRes, ordersRes] = await Promise.all([
      staffCall<Record<string, unknown>>('getSalesAnalytics', {}, {
        // 150s: outlives the 120s server timeout so a cold-instance
        // fallback scan completes client-side too (see reports.ts).
        timeoutSecs: 150,
        prefix: 'Could not load sales analytics',
        offline: offlineMsg,
      }),
      staffCall<{ success?: boolean; orders?: Record<string, unknown>[] }>(
        'getActiveOrders',
        { includeCompleted: true, limit: 10, summaryOnly: true },
        // 150s: same up-to-2,000-doc server scan as the KDS poll; outlives
        // the 120s server timeout so the fresh-cache gate below can pass.
        { timeoutSecs: 150, prefix: 'Could not load recent orders', offline: offlineMsg },
      ),
    ]);
    if (disposed || seq !== fetchSeq) return;
    const authFailure = !analyticsRes.ok && analyticsRes.kind === 'auth'
      ? analyticsRes
      : !ordersRes.ok && ordersRes.kind === 'auth'
        ? ordersRes
        : null;
    if (authFailure) {
      error = authFailure.message;
      errorIsAuth = true;
    } else {
      let analyticsOk = false;
      let ordersOk = false;
      const res = ordersRes.ok ? ordersRes.data : null;
      const raw = res?.orders ?? [];
      if (analyticsRes.ok) {
        const analytics = analyticsRes.data;
        // Trust the analytics total as-is. The old fallback summed itemsCount
        // over the recent-10 page, silently undercounting busy days.
        const items = int(analytics.totalItemsSold);
        if (analytics.success === true) {
          stats = { revenue: int(analytics.totalRevenue), count: int(analytics.orderCount), avg: int(analytics.averageOrderValue), items };
          analyticsOk = true;
        } else {
          error = typeof analytics.message === 'string' && analytics.message ? analytics.message : 'Could not load sales analytics.';
        }
      } else {
        error = analyticsRes.message;
      }

      if (res) {
        if (res.success === true) {
          // Healthy half always paints (codified by staff.test.mjs: recent
          // orders render despite an analytics failure, error banner shown);
          // only the *cache write* below waits for both halves to succeed.
          orders = raw.map(tileFrom);
          ordersOk = true;
        } else if (error === null) {
          error = 'Could not load recent orders.';
        }
      } else if (!ordersRes.ok && error === null) {
        error = ordersRes.message;
      }
      // Persist only a fully fresh snapshot: either half alone succeeding
      // leaves the other half's stale values, which must not be cached as
      // if they were just fetched.
      if (analyticsOk && ordersOk) {
        writeCache(dashboardCacheKey(), { stats, orders });
        hasCachedData = true;
      }
    }
    if (seq !== fetchSeq) return;
    // A View-all sheet fetch that raced this refresh may have stored its
    // (possibly older) list while we were in flight; drop it now so the next
    // sheet open refetches instead of pinning that stale list.
    allOrders = null;
    loading = false;
    if (!disposed) render();
    void loadExceptions();
  }

  async function loadExceptions() {
    if (!getStaff()) return;
    const seq = ++exceptionsSeq;
    // Paint the busy RETRY state before awaiting: without this render the
    // loading flag flips true and back between renders and the disabled
    // RETRYING button never appears (review D2, rebased 2026-12-13). The
    // seq guard supersedes the old exceptionsLoading overlap block: a
    // second call now supersedes (invalidates) the first instead of
    // silently no-oping, and stale responses are dropped below.
    exceptionsLoading = true;
    render();
    const res = await staffCall<{ success?: boolean; exceptions?: Record<string, unknown>[] }>(
      'getPaymentExceptions',
      { status: 'OPEN', limit: 20 },
      // 150s: outlives the 120s server timeout; the fallback pages (up to
      // 1000 docs) on a cold instance.
      { timeoutSecs: 150, prefix: 'Could not load payment exceptions', offline: 'Could not load payment exceptions. Check your connection.' },
    );
    // Clear the loading flag only when this call is still the latest: a
    // superseded call must not flip the flag false before the newer call
    // completes, or the painted RETRYING state clears early (audit P3).
    if (disposed || seq !== exceptionsSeq) return;
    exceptionsLoading = false;
    if (!res.ok) {
      if (res.kind === 'auth') return;
      exceptionsError = res.message;
      render();
      return;
    }
    exceptions = (res.data.exceptions ?? []).map(paymentExceptionTile);
    exceptionsError = null;
    render();
  }

  async function resolveException(tile: PaymentExceptionTile) {
    if (resolvingId || !tile.sessionId) return;
    resolvingId = tile.id;
    render();
    const res = await staffCall<{ success?: boolean; status?: string }>(
      'resolvePaymentException',
      { sessionId: tile.sessionId },
      // 150s like the Payments screen's twin call: outlives the 120s
      // server timeout so a cold-instance resolve is not reported failed.
      { timeoutSecs: 150, prefix: 'Could not resolve payment exception', offline: 'Could not resolve payment exception. Check your connection.' },
    );
    resolvingId = null;
    if (disposed) return;
    if (!res.ok) {
      if (res.kind === 'auth') return;
      render();
      snack(res.message, { color: ERROR, square: true });
      return;
    }
    exceptions = exceptions.filter((e) => e.id !== tile.id);
    // The Payments queue caches each filter view (payments:{filter}); drop
    // those entries so it does not repaint this item as OPEN until refresh.
    for (const f of ['OPEN', 'RESOLVED', 'ALL'] as const) {
      const cached = peekCache<{ exceptions: PaymentExceptionTile[]; hasMore?: boolean }>(`payments:${f}`);
      if (!cached) continue;
      // Mirror payments.ts: OPEN drops the tile, RESOLVED gains it (it is
      // the newest resolved), ALL flips its status. The dashboard tile is a
      // projection, so the RESOLVED prepend goes through
      // `resolvedExceptionForCache` (full shape + status) — the verbatim
      // tile would paint OPEN with a resolve button on the Payments screen.
      // The Payments refetch replaces the entry wholesale on next visit.
      const next = f === 'OPEN'
        ? cached.exceptions.filter((e) => e.id !== tile.id)
        : f === 'RESOLVED'
          ? cached.exceptions.some((e) => e.id === tile.id)
            ? cached.exceptions.map((e) => (e.id === tile.id ? { ...(tile as PaymentExceptionTile & { status?: string }), ...e, status: 'RESOLVED' } : e))
            : [resolvedExceptionForCache(tile) as unknown as PaymentExceptionTile, ...cached.exceptions]
          : cached.exceptions.map((e) => (e.id === tile.id ? { ...(e as PaymentExceptionTile & { status?: string }), status: 'RESOLVED' } : e));
      // Carry the server-reported hasMore through unchanged (review round
      // 1, D3): a local resolve never proves older exceptions absent.
      writeCache(`payments:${f}`, { exceptions: next, hasMore: cached.hasMore === true });
    }
    render();
    snack('Payment exception resolved.', { color: SUCCESS, square: true });
  }

  function stat(label: string, value: string, ico: IconName, color: string) {
    return `<div class="wcard stat" style="--c:${color}"><span class="tint-box">${icon(ico)}</span><p class="stat__value" data-fit>${esc(value)}</p><p class="stat__label">${esc(label)}</p></div>`;
  }

  // L1: the payment-exceptions block is the only section that changes
  // independently (resolve/retry/loading flips), so it patches in place
  // instead of replacing the whole dashboard DOM (and re-running
  // fitValues/diagonals layout reads) on every exceptions-only update —
  // mirroring the KDS per-section guards. mainSig/lastRenderSig track the
  // rest; excSig tracks the exceptions slice.
  let mainSig = '';
  let excSig = '';

  function exceptionsSectionHtml(): string {
    if (!exceptions.length && !exceptionsError) return '';
    return `<h2 class="dsec">PAYMENT EXCEPTIONS</h2>
<div class="pexceptions">
  ${
    exceptionsError
      ? `<div class="derr" role="alert">${icon('warning_amber_rounded')}<span class="derr__text">${esc(exceptionsError)}</span><button type="button" class="dtext" data-act="retry-exceptions"${exceptionsLoading ? ' disabled aria-busy="true"' : ''}>${exceptionsLoading ? 'RETRYING…' : 'RETRY'}</button></div>`
      : exceptions.map((e) => `<article class="pexception" data-exc-id="${esc(e.id)}">
    <div class="pexception__main">
      <p class="pexception__line">${esc(paymentExceptionLine(e))}</p>
      <p class="pexception__meta">${e.lastSeenAt ? `Seen ${esc(e.lastSeenAt)}` : ''}</p>
    </div>
    <button type="button" class="dtext" data-act="resolve-exception" data-exc-session="${esc(e.sessionId)}" data-exc-id="${esc(e.id)}"${resolvingId === e.id ? ' disabled' : ''}>${resolvingId === e.id ? 'RESOLVING…' : 'MARK RESOLVED'}</button>
  </article>`).join('')
  }
</div>`;
  }

  function render() {
    const staff = getStaff();
    const auth = error !== null && errorIsAuth;
    const recent = orders.slice(0, 10);
    const sendingReport = isTelegramSummaryInFlight();
    const exc = JSON.stringify({ exceptions, exceptionsError, exceptionsLoading, resolvingId });
    const nextMainSig = JSON.stringify({ stats, recent, error, auth, loading: loading && !hasCachedData, sendingReport, admin: staff?.isAdmin === true, user: staff?.username ?? '' });
    if (nextMainSig !== mainSig) {
      mainSig = nextMainSig;
      excSig = exc;
      renderMain();
      return;
    }
    // Main unchanged: patch only the exceptions section in place.
    if (exc === excSig) return;
    excSig = exc;
    patchExceptionsSection();
  }

  function patchExceptionsSection(): void {
    const host = el.querySelector<HTMLElement>('[data-exc-host]');
    if (!host) {
      renderMain();
      return;
    }
    host.innerHTML = exceptionsSectionHtml();
  }

  function renderMain() {
    const staff = getStaff();
    const auth = error !== null && errorIsAuth;
    const recent = orders.slice(0, 10);
    const sendingReport = isTelegramSummaryInFlight();
    const sig = JSON.stringify({ stats, recent, error, auth, loading: loading && !hasCachedData, sendingReport, admin: staff?.isAdmin === true, user: staff?.username ?? '', exceptions, exceptionsError, exceptionsLoading, resolvingId });
    if (sig === lastRenderSig) return;
    lastRenderSig = sig;
    const activeAct = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>('button[data-act]')?.dataset.act ?? null;
    el.innerHTML = `
<header class="dhead" data-ga>
  <div class="dhead__row">
    <span class="dhead__logo"><picture><source srcset="/img/luna-logo-240.avif" type="image/avif"><img src="/kiosk/images/luna_logo.webp" alt="" width="30" height="36" decoding="async"></picture></span>
    <div class="dhead__text">
      <h1 class="dhead__name">Luna Bites &amp; Delights</h1>
      <p class="dhead__hi">Welcome, ${esc(staff?.username ?? '')}!</p>
    </div>
    <button type="button" class="dhead__ib" data-act="refresh" title="Refresh Dashboard" aria-label="Refresh dashboard"${loading ? ' disabled' : ''}>${icon('refresh_rounded')}</button>
    <button type="button" class="dhead__ib dhead__ib--narrow" data-act="logout" title="Logout" aria-label="Logout">${icon('logout_rounded')}</button>
    <button type="button" class="dhead__logout" data-act="logout">${icon('logout_rounded')}<span>Logout</span></button>
  </div>
  <p class="dhead__badge">${staff?.isAdmin ? 'ADMIN DASHBOARD' : 'STAFF DASHBOARD'}</p>
</header>
${
  error === null
    ? ''
    : `<div class="derr" role="alert">${icon('warning_amber_rounded')}<span class="derr__text">${esc(error)}</span>${auth ? '<button type="button" class="dtext" data-act="signin">SIGN IN</button>' : ''}<button type="button" class="dtext" data-act="retry">RETRY</button></div>`
}
${loading ? '<div class="dprogress" role="progressbar" aria-label="Loading dashboard"><span></span></div>' : ''}
<h2 class="dsec dsec--first">TODAY'S OVERVIEW</h2>
<div class="dgrid dgrid--kpi">
  ${stat("Today's Sales", pesoText(stats.revenue), 'trending_up_rounded', 'var(--success)')}
  ${stat('Orders', String(stats.count), 'receipt_long_rounded', 'var(--info)')}
  ${stat('Avg order', pesoText(stats.avg), 'analytics_rounded', 'var(--purple)')}
  ${stat('Items sold', String(stats.items), 'shopping_bag_rounded', 'var(--warning)')}
</div>
<div class="dhero">
  <a class="dkds" href="/staff/kds/">
    <span class="dkds__icon">${icon('outdoor_grill_rounded')}</span>
    <span class="dkds__text"><span class="dkds__title">LIVE ORDERS KANBAN (KDS)</span><span class="dkds__sub">Kitchen display, audio alerts &amp; dispatch queue</span></span>
    ${icon('arrow_forward_rounded', 'dkds__arrow')}
  </a>
  <a class="dwalk" href="/kiosk/menu/">
    <span class="dwalk__icon">${icon('storefront_rounded')}</span>
    <span class="dwalk__title">New Walk-in Order</span>
    ${icon('arrow_forward_rounded', 'dwalk__arrow')}
  </a>
</div>
<h2 class="dsec">QUICK ACTIONS</h2>
<div class="dgrid dgrid--actions">
  ${ACTIONS.map((a) => `<button type="button" class="wcard daction" data-act="${a.act}" style="--c:${a.color}"${a.act === 'telegram' && sendingReport ? ' aria-busy="true" aria-disabled="true"' : ''}><span class="tint-box">${icon(a.act === 'telegram' && sendingReport ? 'hourglass_empty_rounded' : a.icon)}</span><span class="daction__title">${a.act === 'telegram' && sendingReport ? 'Sending...' : a.title}</span><span class="daction__sub">${a.sub}</span></button>`).join('')}
</div>
<div data-exc-host>${exceptionsSectionHtml()}</div>
<div class="dsec-row">
  <h2 class="dsec">RECENT ORDERS</h2>
  ${recent.length ? '<button type="button" class="dtext" data-act="history">View all</button>' : ''}
</div>
${
  recent.length
    ? recent.map(orderTile).join('')
    : `<div class="dempty">${icon('receipt_long_outlined')}<p class="dempty__title">No recent orders</p><p class="dempty__sub">Start by placing a walk-in order!</p></div>`
}`;
    fitValues(el);
    diagonals(el);
    if (activeAct) {
      el.querySelector<HTMLElement>(`button[data-act="${activeAct}"]`)?.focus();
    }
  }

  function openPinDialog() {
    const d = showDialog(`
<h2 class="sdialog__title">${icon('pin_rounded')}<span>CHANGE PIN</span></h2>
<form data-pin-form novalidate>
  <div class="sdialog__content">
    <div class="pinchange">
      <label class="login__field"><span class="login__label">CURRENT PASSWORD</span>
        <span class="login__input">${icon('lock_outline_rounded')}<input name="currentPassword" type="password" autocomplete="current-password" enterkeyhint="next" placeholder="Confirm your password"></span>
      </label>
      <label class="login__field"><span class="login__label">NEW PIN (6–8 DIGITS)</span>
        <span class="login__input">${icon('pin_rounded')}<input name="newPin" type="password" inputmode="numeric" autocomplete="off" maxlength="8" enterkeyhint="next" placeholder="New PIN"></span>
      </label>
      <label class="login__field"><span class="login__label">CONFIRM NEW PIN</span>
        <span class="login__input">${icon('pin_rounded')}<input name="confirmPin" type="password" inputmode="numeric" autocomplete="off" maxlength="8" enterkeyhint="go" placeholder="Repeat new PIN"></span>
      </label>
      <p class="pinchange__err" role="alert" data-pin-error hidden></p>
    </div>
  </div>
  <div class="sdialog__actions">
    <button type="button" class="sdialog__text" data-pin-cancel>CANCEL</button>
    <button type="submit" class="sdialog__go" data-pin-save>CHANGE PIN</button>
  </div>
</form>`);
    const form = d.querySelector<HTMLFormElement>('[data-pin-form]')!;
    const errEl = d.querySelector<HTMLElement>('[data-pin-error]')!;
    const saveBtn = d.querySelector<HTMLButtonElement>('[data-pin-save]')!;
    const cancelBtn = d.querySelector<HTMLButtonElement>('[data-pin-cancel]')!;
    const currentEl = d.querySelector<HTMLInputElement>('[name="currentPassword"]')!;
    const newEl = d.querySelector<HTMLInputElement>('[name="newPin"]')!;
    const confirmEl = d.querySelector<HTMLInputElement>('[name="confirmPin"]')!;
    const showError = (msg: string) => {
      errEl.textContent = msg;
      errEl.hidden = false;
    };
    cancelBtn.addEventListener('click', () => d.close());
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (disposed || saveBtn.disabled) return;
      const currentPassword = currentEl.value;
      const newPin = newEl.value.trim();
      const confirmPin = confirmEl.value.trim();
      if (!currentPassword) return showError('Enter your current password.');
      if (!/^[0-9]{6,8}$/.test(newPin)) return showError('New PIN must be 6–8 digits.');
      if (newPin !== confirmPin) return showError('New PINs do not match.');
      void (async () => {
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      errEl.hidden = true;
      try {
        // updateStaffPin throws failed-precondition for a wrong current
        // password (structured code, audit L4 — no prose coupling).
        // `signedInCodes` keeps that case inline in this dialog; a real
        // expiry (unauthenticated / "Session revoked") still classifies
        // as auth below and closes it.
        const res = await staffCall<{ success?: boolean; message?: string }>('updateStaffPin', { currentPassword, newPin }, { timeoutSecs: 150, logoutOnAuth: false, signedInCodes: ['failed-precondition'] });
        if (disposed || !d.isConnected) return;
        if (res.ok && res.data.success === true) {
          d.close();
          snack('PIN changed. Use it next time you sign in.', { color: SUCCESS, square: true });
          return;
        }
        if (!res.ok && res.kind === 'auth') {
          d.close();
          snack(res.message, { color: ERROR, square: true });
          return;
        }
        showError(res.ok ? (res.data.message ?? 'PIN change failed.') : res.message);
        saveBtn.disabled = false;
        cancelBtn.disabled = false;
      } catch {
        if (disposed || !d.isConnected) return;
        showError('Could not reach the server. Try again.');
        saveBtn.disabled = false;
        cancelBtn.disabled = false;
      }
      })();
    });
    currentEl.focus();
  }

  async function showSheet() {
    if (sheetLoading || !getStaff()) return;
    if (!orders.length) {
      snack('No recent orders.', { color: 'var(--plate)', seconds: 4 });
      return;
    }
    const seq = fetchSeq;
    sheetLoading = true;
    try {
      let list = allOrders ?? orders;
      if (allOrders === null && orders.length >= 10) {
        const res = await staffCall<{ success?: boolean; orders?: Record<string, unknown>[] }>('getActiveOrders', {
          includeCompleted: true,
          limit: DASHBOARD_SHEET_LIMIT,
          summaryOnly: true,
        // 150s: outlives the 120s server timeout (same scan as :202).
        }, { timeoutSecs: 150 });
        if (disposed || !getStaff()) return;
        if (seq !== fetchSeq) {
          // A refresh raced this sheet fetch; its list is stale, so say so
          // instead of silently doing nothing on the tap.
          snack('Refreshing orders — tap View all again in a moment.', { color: 'var(--plate)', seconds: 4 });
          return;
        }
        if (!res.ok) {
          if (res.kind === 'auth') return;
          // Fall back to the already-loaded recent orders if the expanded fetch fails.
        } else if (res.data.success === true && Array.isArray(res.data.orders)) {
          allOrders = res.data.orders.map(tileFrom);
          list = allOrders;
        }
      }
      // Without a successful expanded fetch the list is just the recent-10
      // payload, which may itself be capped — never label it a total.
      const countLabel = allOrders === null ? 'Latest orders' : orderSheetCountLabel(list.length);
      const d = showDialog(
        `<div class="osheet__panel">
  <span class="osheet__handle"></span>
  <div class="osheet__head"><h2 class="osheet__title" id="osheet-title">All orders</h2><span class="osheet__count">${esc(countLabel)}</span></div>
  <hr class="kdivider">
  <div class="osheet__list">${list.map(orderTile).join('')}</div>
</div>`,
        'osheet',
      );
      d.setAttribute('aria-labelledby', 'osheet-title');
    } finally {
      sheetLoading = false;
    }
  }

  el.addEventListener('click', (ev) => {
    const t = (ev.target as HTMLElement).closest<HTMLElement>('button[data-act]');
    if (!t || t.hasAttribute('disabled') || t.getAttribute('aria-disabled') === 'true') return;
    const act = t.dataset.act;
    if (act === 'refresh' || act === 'retry') void fetchData();
    else if (act === 'retry-exceptions') void loadExceptions();
    else if (act === 'resolve-exception') {
      const sessionId = t.dataset.excSession ?? '';
      const tile = exceptions.find((e) => e.sessionId === sessionId);
      if (tile) void resolveException(tile);
    }
    else if (act === 'signin') void logout();
    else if (act === 'logout') {
      cart.clear();
      void logout().then(() => go('/'));
    } else if (act === 'analytics') go('/staff/analytics');
    else if (act === 'lifetime') go('/staff/lifetime');
    else if (act === 'history') void showSheet();
    else if (act === 'menu') go('/staff/menu');
    else if (act === 'kds') go('/staff/kds');
    else if (act === 'notes') go('/staff/notes');
    else if (act === 'telegram') {
      if (isTelegramSummaryInFlight() || !getStaff()) return;
      void triggerTelegramSummary(() => !disposed);
    }
    else if (act === 'pin') { if (getStaff()) openPinDialog(); }
  });

  let resizeRaf = 0;
  const onResize = () => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      if (disposed) return;
      clearFitCache(el);
      fitValues(el);
      diagonals(el);
    });
  };
  addEventListener('resize', onResize);
  // A scale measured under the fallback font sticks via the cache after the
  // webfont loads; refit once fonts are ready (mirrors kiosk fitLabels).
  void document.fonts?.ready.then(() => {
    if (disposed) return;
    clearFitCache(el);
    fitValues(el);
    diagonals(el);
  });
  const cached = peekCache<DashboardPayload>(dashboardCacheKey());
  if (cached) {
    stats = cached.stats;
    orders = cached.orders;
    loading = false;
    hasCachedData = true;
  }
  render();
  void fetchData();
  return () => {
    disposed = true;
    unbindNav();
    cancelAnimationFrame(resizeRaf);
    removeEventListener('resize', onResize);
  };
}

/**
 * FittedBox(scaleDown): a value wider than its card shrinks to fit.
 * Skips the layout-forcing reads only when the same text at the same parent
 * width was measured recently. `render()` rebuilds `innerHTML`, so the cache
 * is keyed by text content + parent-box width (not per DOM node); nested
 * renders at the same width (e.g. a loading-flag flip) reuse the scale
 * instead of paying forced reflows, while a changed value or width
 * re-measures. `clearFitCache` (resize) drops every width entry for the
 * scope's texts so the next fit re-measures.
 */
/**
 * Hard cap on the fit-scale cache (P3): one entry per distinct
 * `width|text` pair ever measured. Revenue strings change daily and orphan
 * entries otherwise accumulate for the whole tablet session. Beyond the cap
 * the oldest-inserted entry is evicted; `get` re-inserts so hot entries stay
 * (simple LRU). `CODING_STANDARDS.md`: every module-level cache needs a
 * bounded TTL or invalidation condition — this cap plus `clearFitCache`
 * (resize) satisfy it.
 */
const FIT_CACHE_MAX = 256;
const fitCache = new Map<string, number>();

function fitCacheSet(key: string, value: number): void {
  if (fitCache.has(key)) fitCache.delete(key);
  fitCache.set(key, value);
  while (fitCache.size > FIT_CACHE_MAX) {
    const oldest = fitCache.keys().next().value;
    if (oldest === undefined) break;
    fitCache.delete(oldest);
  }
}

function fitCacheGet(key: string): number | undefined {
  const value = fitCache.get(key);
  if (value !== undefined) {
    fitCache.delete(key);
    fitCache.set(key, value);
  }
  return value;
}

function fitScaleKey(el: HTMLElement): string {
  const parentWidth = el.parentElement?.clientWidth ?? 0;
  return `${parentWidth}|${el.textContent ?? ''}`;
}

export function fitValues(scope: HTMLElement): void {
  const nodes = Array.from(scope.querySelectorAll<HTMLElement>('[data-fit]'));
  if (!nodes.length) return;
  const keys = new Map<HTMLElement, string>(nodes.map((v) => [v, fitScaleKey(v)]));
  const fresh = nodes.filter((v) => fitCacheGet(keys.get(v)!) === undefined);
  const freshSet = new Set(fresh);
  // Cached nodes (rebuilt by innerHTML): re-apply their scale to the new DOM
  // nodes without layout reads — in a mixed render they must not lose the
  // shrink just because a sibling stat changed.
  for (const v of nodes) {
    if (freshSet.has(v)) continue;
    const s = fitCacheGet(keys.get(v)!);
    if (s !== undefined) v.style.transform = s < 1 ? `scale(${s})` : '';
  }
  if (!fresh.length) return;
  for (const v of fresh) v.style.transform = '';
  const scales = fresh.map((v) => {
    const parent = v.parentElement!;
    const cs = getComputedStyle(parent);
    const box = parent.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const w = v.scrollWidth;
    return w > box && box > 0 ? box / w : 1;
  });
  fresh.forEach((v, i) => {
    const s = scales[i] ?? 1;
    fitCacheSet(keys.get(v)!, s);
    if (s < 1) v.style.transform = `scale(${s})`;
  });
}

/**
 * Drops cached scales for this scope's fitted values (call on resize, where
 * box widths change). Clears every width entry for the scope's texts so the
 * next `fitValues` re-measures at the new width (keying by current width
 * alone would orphan the old-width entries).
 */
export function clearFitCache(scope: HTMLElement): void {
  const texts = new Set([...scope.querySelectorAll<HTMLElement>('[data-fit]')].map((v) => v.textContent ?? ''));
  for (const key of [...fitCache.keys()]) {
    if (texts.has(key.slice(key.indexOf('|') + 1))) fitCache.delete(key);
  }
}
