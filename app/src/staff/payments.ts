import { $ } from '../kiosk/dom.ts';
import { snack } from '../kiosk/snackbar.ts';
import { peekCache, writeCache } from './cache.ts';
import { staffCall } from './call.ts';
import { bindStaffNav, staffNav } from './nav.ts';
import { type Staff } from './session.ts';
import { esc, ERROR, go, icon, SUCCESS } from './ui.ts';

export type PaymentExceptionFilter = 'OPEN' | 'RESOLVED' | 'ALL';

export interface PaymentException {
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

const FILTERS: readonly PaymentExceptionFilter[] = ['OPEN', 'RESOLVED', 'ALL'];

export function formatPeso(centavos: number | null): string {
  if (centavos === null || !Number.isFinite(centavos)) return '—';
  return `₱${(centavos / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatExceptionTime(iso: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  // PHT so exception times agree with Dashboard/Notes on any device timezone.
  const datePart = dt.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' });
  const timePart = dt.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' });
  return `${datePart} · ${timePart}`;
}

export function renderExceptionCard(ex: PaymentException, resolvingId: string | null = null): string {
  const isOpen = ex.status !== 'RESOLVED';
  const time = formatExceptionTime(ex.lastSeenAt);
  const details: string[] = [];
  if (ex.referenceNumber) details.push(`Ref: ${esc(ex.referenceNumber)}`);
  if (ex.orderDocId) details.push(`Order: ${esc(ex.orderDocId)}`);
  if (ex.sessionId) details.push(`Session: ${esc(ex.sessionId)}`);
  if (ex.paymentId) details.push(`Payment: ${esc(ex.paymentId)}`);
  const isResolving = resolvingId === ex.id;
  const resolveButton = isOpen && ex.sessionId
    ? `<button type="button" class="spay__resolve" data-act="resolve" data-exc-id="${esc(ex.id)}" data-exc-session="${esc(ex.sessionId)}"${isResolving ? ' disabled' : ''}>${isResolving ? 'Resolving…' : 'Mark resolved'}</button>`
    : '';

  return `<article class="spay-card${isOpen ? '' : ' is-resolved'}" data-exception-id="${esc(ex.id)}">
  <div class="spay-card__top">
    <span class="spay-tag ${isOpen ? 'spay-tag--open' : 'spay-tag--resolved'}">${isOpen ? 'Needs review' : 'Resolved'}</span>
    ${ex.source ? `<span class="spay-tag spay-tag--source">${esc(ex.source)}</span>` : ''}
    ${time ? `<span class="spay-card__time">${esc(time)}</span>` : ''}
  </div>
  <p class="spay-card__reason">${esc(ex.reason || 'Payment could not attach to an order.')}</p>
  <p class="spay-card__amounts">Paid <strong>${esc(formatPeso(ex.paidCentavos))}</strong> · Expected <strong>${esc(formatPeso(ex.expectedCentavos))}</strong></p>
  ${details.length ? `<p class="spay-card__meta">${details.join(' · ')}</p>` : ''}
  ${resolveButton}
</article>`;
}

export function mountPayments(root: HTMLElement, getStaff: () => Staff | null): () => void {
  let disposed = false;
  let fetchSeq = 0;
  let loading = false;
  let error: string | null = null;
  let filter: PaymentExceptionFilter = 'OPEN';
  let exceptions: PaymentException[] = [];
  let hasMoreExceptions = false;
  let resolvingId: string | null = null;

  root.innerHTML = `<div class="staff-shell">${staffNav('payments', getStaff())}<div class="spay">
  <header class="appbar spay__bar">
    <button type="button" class="icon-btn" data-act="back" aria-label="Back to dashboard">${icon('arrow_back')}</button>
    <h1 class="appbar__title spay__title">PAYMENT EXCEPTIONS</h1>
    <button type="button" class="icon-btn spay__refresh" data-act="refresh" aria-label="Refresh payment exceptions">${icon('refresh_rounded')}</button>
  </header>
  <main class="spay__main" data-payments-body></main>
</div></div>`;
  const unbindNav = bindStaffNav(root, getStaff);

  const bodyEl = $('[data-payments-body]', root);

  function render() {
    const filterBar = `<div class="spay__filters" role="group" aria-label="Filter payment exceptions">
      ${FILTERS.map((f) => `<button type="button" class="spay__tab${filter === f ? ' is-active' : ''}" aria-pressed="${filter === f}" data-filter="${f}">${f === 'OPEN' ? 'Open' : f === 'RESOLVED' ? 'Resolved' : 'All'}${filter === f && exceptions.length ? ` <span class="spay__count">${exceptions.length}</span>` : ''}</button>`).join('')}
    </div>`;

    if (loading && exceptions.length === 0) {
      bodyEl.innerHTML = `${filterBar}<div class="spay__empty"><p class="spay__empty-title">Loading payment exceptions…</p></div>`;
      return;
    }

    if (error && exceptions.length === 0) {
      bodyEl.innerHTML = `${filterBar}<div class="spay__err"><p>${esc(error)}</p><button type="button" class="spay__retry" data-act="refresh">Try again</button></div>`;
      return;
    }

    const listHtml = exceptions.length
      ? `<div class="spay__list">${exceptions.map((ex) => renderExceptionCard(ex, resolvingId)).join('')}</div>`
      : `<div class="spay__empty">
          ${icon('done_all_rounded')}
          <p class="spay__empty-title">${filter === 'OPEN' ? 'No stuck payments' : 'No exceptions here'}</p>
          <p class="spay__empty-sub">${filter === 'OPEN' ? 'Verified payments that could not attach to an order will appear here.' : 'Resolved payment exceptions will appear here.'}</p>
        </div>`;

    // The server caps the list at 100 and reports `hasMore` (it fetches
    // limit+1); say so instead of presenting the page as the whole queue.
    // A queue of exactly 100 nothing-older shows no warning.
    const truncationHtml = hasMoreExceptions
      ? `<p class="spay__banner" role="status">Showing the latest ${exceptions.length} exceptions. Older exceptions are not loaded.</p>`
      : '';
    bodyEl.innerHTML = `${filterBar}${error ? `<p class="spay__banner" role="alert">${esc(error)}</p>` : ''}${truncationHtml}${listHtml}`;
  }

  async function fetchExceptions() {
    if (!getStaff()) return;
    const seq = ++fetchSeq;
    const cached = peekCache<{ exceptions: PaymentException[]; hasMore?: boolean }>(`payments:${filter}`);
    if (cached) {
      exceptions = cached.exceptions;
      hasMoreExceptions = cached.hasMore === true;
      loading = false;
    } else {
      loading = true;
    }
    error = null;
    render();
    const res = await staffCall<{ success?: boolean; error?: string; exceptions?: PaymentException[]; hasMore?: boolean }>(
      'getPaymentExceptions',
      { status: filter },
      // 150s: outlives the 120s server timeout on a cold instance.
      { timeoutSecs: 150, prefix: 'Could not load payment exceptions', offline: 'Could not load payment exceptions. Check your connection.' },
    );
    if (disposed || seq !== fetchSeq) return;
    if (!res.ok) {
      if (res.kind === 'auth') return;
      loading = false;
      error = res.message;
      render();
      return;
    }
    if (res.data.success === false) {
      loading = false;
      error = res.data.error || 'Could not load payment exceptions.';
      render();
      return;
    }
    exceptions = Array.isArray(res.data.exceptions) ? res.data.exceptions : [];
    hasMoreExceptions = res.data.hasMore === true;
    writeCache(`payments:${filter}`, { exceptions, hasMore: hasMoreExceptions });
    loading = false;
    render();
  }

  async function resolveException(ex: PaymentException) {
    if (resolvingId || !ex.sessionId) return;
    resolvingId = ex.id;
    render();
    const res = await staffCall<{ success?: boolean; status?: string }>(
      'resolvePaymentException',
      { sessionId: ex.sessionId },
      // 150s like the sibling fetch: outlives the 120s server timeout so a
      // cold-instance resolve is not reported failed after landing.
      { timeoutSecs: 150, prefix: 'Could not resolve payment exception', offline: 'Could not resolve payment exception. Check your connection.' },
    );
    if (resolvingId === ex.id) resolvingId = null;
    if (disposed) return;
    if (!res.ok) {
      render();
      if (res.kind !== 'auth') snack(res.message, { color: ERROR, square: true });
      return;
    }
    // Keep every cached filter view truthful (mirrors the dashboard):
    // OPEN drops the tile, RESOLVED gains it (newest-first), ALL flips its
    // status. The current view updates in place without a refetch.
    const resolvedTile: PaymentException = { ...ex, status: 'RESOLVED' };
    for (const f of FILTERS) {
      const cached = peekCache<{ exceptions: PaymentException[]; hasMore?: boolean }>(`payments:${f}`);
      if (!cached) continue;
      const next = f === 'OPEN'
        ? cached.exceptions.filter((e) => e.id !== ex.id)
        : f === 'RESOLVED'
          ? cached.exceptions.some((e) => e.id === ex.id)
            ? cached.exceptions.map((e) => (e.id === ex.id ? { ...e, status: 'RESOLVED' } : e))
            : [resolvedTile, ...cached.exceptions]
          : cached.exceptions.map((e) => (e.id === ex.id ? { ...e, status: 'RESOLVED' } : e));
      // hasMore is server-reported (limit+1 probe): a local resolve changes
      // only which tiles are loaded, never whether older ones exist. Keep
      // it regardless of tile presence — only the next server fetch may
      // clear it. (Review round 1, D3.)
      writeCache(`payments:${f}`, { exceptions: next, hasMore: cached.hasMore === true });
    }
    exceptions = filter === 'OPEN'
      ? exceptions.filter((e) => e.id !== ex.id)
      : filter === 'RESOLVED'
        ? exceptions.some((e) => e.id === ex.id)
          ? exceptions.map((e) => (e.id === ex.id ? { ...e, status: 'RESOLVED' } : e))
          : [resolvedTile, ...exceptions]
        : exceptions.map((e) => (e.id === ex.id ? { ...e, status: 'RESOLVED' } : e));
    // hasMoreExceptions stays as the server reported it: resolving one tile
    // from a full page leaves 99 loaded with older exceptions still
    // unloaded, so the banner must not hide (review round 1, D3). Only the
    // next fetchExceptions() may clear it.
    writeCache(`payments:${filter}`, { exceptions, hasMore: hasMoreExceptions });
    render();
    snack('Payment exception resolved.', { color: SUCCESS, square: true });
  }

  function onRootClick(ev: Event) {
    if (disposed) return;
    const target = (ev.target as HTMLElement).closest<HTMLElement>('button');
    if (!target || target.hasAttribute('disabled')) return;
    if (target.dataset.act === 'back') {
      go('/staff/dashboard');
      return;
    }
    if (target.dataset.act === 'refresh') {
      void fetchExceptions();
      return;
    }
    if (target.dataset.act === 'resolve') {
      const excId = target.dataset.excId ?? '';
      const tile = exceptions.find((e) => e.id === excId);
      if (tile) void resolveException(tile);
      return;
    }
    const nextFilter = target.dataset.filter as PaymentExceptionFilter | undefined;
    if (nextFilter && FILTERS.includes(nextFilter) && nextFilter !== filter) {
      filter = nextFilter;
      exceptions = [];
      hasMoreExceptions = false;
      void fetchExceptions();
    }
  }

  root.addEventListener('click', onRootClick);

  const cached = peekCache<{ exceptions: PaymentException[]; hasMore?: boolean }>(`payments:${filter}`);
  if (cached) {
    exceptions = cached.exceptions;
    hasMoreExceptions = cached.hasMore === true;
    loading = false;
  }
  render();
  void fetchExceptions();
  return () => {
    disposed = true;
    unbindNav();
    root.removeEventListener('click', onRootClick);
  };
}
