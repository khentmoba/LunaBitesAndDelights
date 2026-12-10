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
  const datePart = dt.toLocaleDateString('en-PH', { month: 'short', day: 'numeric' });
  const timePart = dt.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' });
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
    const filterBar = `<div class="spay__filters" role="tablist" aria-label="Filter payment exceptions">
      ${FILTERS.map((f) => `<button type="button" role="tab" class="spay__tab${filter === f ? ' is-active' : ''}" aria-selected="${filter === f}" data-filter="${f}">${f === 'OPEN' ? 'Open' : f === 'RESOLVED' ? 'Resolved' : 'All'}${filter === f && exceptions.length ? ` <span class="spay__count">${exceptions.length}</span>` : ''}</button>`).join('')}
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

    // The server caps the list at 100; say so instead of presenting the page
    // as the whole queue (mirrors the Notes truncation banner).
    const truncationHtml = exceptions.length >= 100
      ? `<p class="spay__banner" role="status">Showing the latest ${exceptions.length} exceptions. Older exceptions are not loaded.</p>`
      : '';
    bodyEl.innerHTML = `${filterBar}${error ? `<p class="spay__banner" role="alert">${esc(error)}</p>` : ''}${truncationHtml}${listHtml}`;
  }

  async function fetchExceptions() {
    if (!getStaff()) return;
    const seq = ++fetchSeq;
    const cached = peekCache<{ exceptions: PaymentException[] }>(`payments:${filter}`);
    if (cached) {
      exceptions = cached.exceptions;
      loading = false;
    } else {
      loading = true;
    }
    error = null;
    render();
    const res = await staffCall<{ success?: boolean; error?: string; exceptions?: PaymentException[] }>(
      'getPaymentExceptions',
      { status: filter },
      { timeoutSecs: 60, prefix: 'Could not load payment exceptions', offline: 'Could not load payment exceptions. Check your connection.' },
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
    writeCache(`payments:${filter}`, { exceptions });
    loading = false;
    render();
  }

  async function resolveException(ex: Pick<PaymentException, 'id' | 'sessionId'>) {
    if (resolvingId || !ex.sessionId) return;
    resolvingId = ex.id;
    render();
    const res = await staffCall<{ success?: boolean; status?: string }>(
      'resolvePaymentException',
      { sessionId: ex.sessionId },
      { prefix: 'Could not resolve payment exception', offline: 'Could not resolve payment exception. Check your connection.' },
    );
    if (resolvingId === ex.id) resolvingId = null;
    if (disposed) return;
    if (!res.ok) {
      render();
      if (res.kind !== 'auth') snack(res.message, { color: ERROR, square: true });
      return;
    }
    // Keep every cached filter view truthful: drop the tile from the open
    // list, or flip it to RESOLVED in the resolved/all views, then re-write
    // the current filter's cache entry.
    exceptions = filter === 'OPEN'
      ? exceptions.filter((e) => e.id !== ex.id)
      : exceptions.map((e) => (e.id === ex.id ? { ...e, status: 'RESOLVED' } : e));
    writeCache(`payments:${filter}`, { exceptions });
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
      const sessionId = target.dataset.excSession ?? '';
      if (excId) void resolveException({ id: excId, sessionId });
      return;
    }
    const nextFilter = target.dataset.filter as PaymentExceptionFilter | undefined;
    if (nextFilter && FILTERS.includes(nextFilter) && nextFilter !== filter) {
      filter = nextFilter;
      exceptions = [];
      void fetchExceptions();
    }
  }

  root.addEventListener('click', onRootClick);

  const cached = peekCache<{ exceptions: PaymentException[] }>(`payments:${filter}`);
  if (cached) {
    exceptions = cached.exceptions;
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
