// Live order progress tracker for /kiosk/receipt/.
// Polls the non-PII `getOrderStatus` callable with the order's scoped statusToken,
// pausing while hidden and stopping once the order reaches Completed or Cancelled.
import { esc } from './dom.ts';
import { glyph } from './icons.ts';
import type { OrderType } from './order.ts';

export type OrderStatus = 'Pending' | 'Preparing' | 'Ready' | 'Completed' | 'Cancelled';

export interface OrderStatusResponse {
  success?: boolean;
  status?: string;
  paymentStatus?: string;
  updatedAtMs?: number;
}

export interface ReceiptStatusOptions {
  docId: string;
  statusToken: string;
  orderType: OrderType;
  pollMs?: number;
  fetchStatus?: (docId: string, statusToken: string) => Promise<OrderStatusResponse>;
}

const DEFAULT_POLL_MS = 15_000;
/**
 * After this many successful polls the tracker spaces out (PERF-3): most
 * orders reach Preparing/Ready within minutes, so a receipt left open for
 * an hour otherwise costs a read every 15s per tab indefinitely. The
 * step-up is modest (15s → 30s after ~5 min) — status still feels live and
 * Refresh stays instant. (Audit M3 removed the old write-charged per-order
 * rate bucket; token-valid polls now charge no limiter at all — see
 * functions/src/orders/order_status.ts.)
 */
export const SLOW_POLL_AFTER_SUCCESSES = 20;
export const SLOW_POLL_MS = 30_000;

export function normalizeOrderStatus(raw: unknown): OrderStatus {
  if (raw === 'Preparing' || raw === 'Ready' || raw === 'Completed' || raw === 'Cancelled') {
    return raw;
  }
  return 'Pending';
}

export function isTerminalOrderStatus(status: OrderStatus): boolean {
  return status === 'Completed' || status === 'Cancelled';
}

/** 0 = Pending, 1 = Preparing, 2 = Ready/Completed, -1 = Cancelled. */
export function statusStepIndex(status: OrderStatus): number {
  if (status === 'Cancelled') return -1;
  if (status === 'Preparing') return 1;
  if (status === 'Ready' || status === 'Completed') return 2;
  return 0;
}

export function statusCopy(status: OrderStatus, orderType: OrderType): { headline: string; detail: string } {
  const isDelivery = orderType === 'Delivery';
  switch (status) {
    case 'Preparing':
      return {
        headline: 'Preparing your order',
        detail: 'The kitchen is cooking your food now.',
      };
    case 'Ready':
      return {
        headline: isDelivery ? 'Ready for rider' : 'Ready for pickup',
        detail: isDelivery
          ? 'Packed and ready for dispatch to your address.'
          : 'Your order is ready at the Luna counter.',
      };
    case 'Completed':
      return {
        headline: isDelivery ? 'Order delivered' : 'Order completed',
        detail: 'Thank you for ordering from Luna Bites & Delights!',
      };
    case 'Cancelled':
      return {
        headline: 'Order cancelled',
        detail: 'This order was cancelled. Please contact staff if you have questions.',
      };
    default:
      return {
        headline: 'Order received',
        detail: 'Queued for the kitchen—this updates automatically.',
      };
  }
}

const UPDATED_CLOCK = new Intl.DateTimeFormat('en-PH', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'Asia/Manila',
});

function formatUpdatedClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  // PHT to match the receipt's server TIME row; a device set to another
  // timezone (e.g. an OFW family's phone) must not show a different clock.
  return `Updated ${UPDATED_CLOCK.format(new Date(ms))}`;
}

function errorCodeOf(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const raw = (err as { code?: unknown }).code;
  return typeof raw === 'string' ? raw.replace(/^functions\//, '') : '';
}

async function defaultFetchStatus(docId: string, statusToken: string): Promise<OrderStatusResponse> {
  const { callFn } = await import('./firebase.ts');
  // 150s, the fleet convention: outlives the 120s server timeout so a slow
  // cold instance resolves instead of incrementing the consecutive-error
  // counter and painting "could not reach the kitchen" while the server was
  // merely slow. Refresh stays safe: poll() below is single-flight (a fetch
  // already in progress short-circuits re-entry from timer, Refresh, and
  // visibility alike) and the button disables while refreshing, so a wedged
  // fetch cannot stack polls or charge the rate bucket more than once.
  return callFn<OrderStatusResponse>('getOrderStatus', { docId, statusToken }, 150);
}

/**
 * Mounts the live kitchen-progress tracker into `root` and returns a disposer.
 * Cleans up timers and visibility listeners on dispose or terminal status.
 */
export function mountReceiptStatus(root: HTMLElement, opts: ReceiptStatusOptions): () => void {
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const fetchStatus = opts.fetchStatus ?? defaultFetchStatus;

  let disposed = false;
  let fetchSeq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let currentStatus: OrderStatus = 'Pending';
  let updatedAtMs = 0;
  let refreshing = false;
  let errorText = '';
  let stopped = false;
  let successfulPolls = 0;

  const steps: readonly { label: string; icon: string }[] = [
    { label: 'Received', icon: glyph('hourglass_top_outlined') },
    { label: 'Preparing', icon: glyph('outdoor_grill_outlined') },
    { label: opts.orderType === 'Delivery' ? 'Ready for rider' : 'Ready for pickup', icon: glyph('done_all_rounded') },
  ];

  root.hidden = false;
  root.innerHTML = `
    <div class="rc-track__head">
      <h3 class="rc-track__title" data-track-title>Order received</h3>
      <button type="button" class="rc-track__refresh" data-track-refresh aria-label="Refresh order status">
        <span class="icon" aria-hidden="true">${glyph('refresh_rounded')}</span>
        <span>Refresh</span>
      </button>
    </div>
    <p class="rc-track__detail" role="status" aria-live="polite" data-track-detail>Queued for the kitchen—this updates automatically.</p>
    <ol class="rc-steps" data-track-steps>
      ${steps
        .map(
          (s, idx) => `<li class="rc-step" data-step="${idx}"><span class="rc-step__dot" aria-hidden="true"><span class="icon">${s.icon}</span></span><span class="rc-step__label">${esc(s.label)}</span></li>`,
        )
        .join('')}
    </ol>
    <p class="rc-track__meta" data-track-meta></p>
  `;

  const titleEl = root.querySelector<HTMLElement>('[data-track-title]')!;
  const detailEl = root.querySelector<HTMLElement>('[data-track-detail]')!;
  const metaEl = root.querySelector<HTMLElement>('[data-track-meta]')!;
  const refreshBtn = root.querySelector<HTMLButtonElement>('[data-track-refresh]')!;
  const stepEls = Array.from(root.querySelectorAll<HTMLLIElement>('[data-step]'));

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function paint() {
    const copy = statusCopy(currentStatus, opts.orderType);
    const activeIdx = statusStepIndex(currentStatus);
    const isCancelled = currentStatus === 'Cancelled';
    const isDone = currentStatus === 'Ready' || currentStatus === 'Completed';

    root.classList.toggle('is-cancelled', isCancelled);
    root.classList.toggle('is-done', isDone);
    titleEl.textContent = copy.headline;
    detailEl.textContent = errorText || copy.detail;

    stepEls.forEach((el, idx) => {
      const reached = !isCancelled && idx <= activeIdx;
      const current = !isCancelled && idx === activeIdx;
      el.classList.toggle('is-reached', reached);
      el.classList.toggle('is-current', current);
      if (current) el.setAttribute('aria-current', 'step');
      else el.removeAttribute('aria-current');
    });

    const clock = formatUpdatedClock(updatedAtMs);
    // D3: real responses always carry a clock, so the stepped-up cadence
    // must ride alongside it or it never shows. Base cadence stays implicit
    // in the clock line (the initial-paint text still says 15s).
    const slowPolling = successfulPolls >= SLOW_POLL_AFTER_SUCCESSES;
    const baseMeta = clock || (slowPolling ? 'Auto-updates every 30s' : 'Auto-updates every 15s');
    metaEl.textContent = stopped && isTerminalOrderStatus(currentStatus)
      ? clock || 'Final status'
      : refreshing
        ? 'Checking kitchen status...'
        : slowPolling && clock
          ? `${clock} · Auto-updates every 30s`
          : baseMeta;

    refreshBtn.disabled = refreshing || stopped;
    // A stopped-but-non-terminal tracker (not-found / invalid-argument)
    // must not leave a dead Refresh button visible: it is disabled and
    // onRefresh no-ops while stopped (B4).
    refreshBtn.hidden = stopped || isTerminalOrderStatus(currentStatus);
  }

  let consecutiveErrors = 0;

  function scheduleNext() {
    clearTimer();
    if (disposed || stopped) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    // Exponential backoff with jitter on consecutive failures (15s → 30s →
    // 60s → 120s cap, reset on success) so a down server or a shared-NAT
    // rate-limit (`resource-exhausted`) is not hammered every 15s by every
    // open receipt tab. Success resets the ladder. After
    // SLOW_POLL_AFTER_SUCCESSES successes the base interval steps up to
    // SLOW_POLL_MS (PERF-3) — a long-open receipt tab no longer polls at
    // full rate for its whole lifetime; failures keep the ladder above.
    const baseMs = successfulPolls >= SLOW_POLL_AFTER_SUCCESSES ? Math.max(pollMs, SLOW_POLL_MS) : pollMs;
    const backoff = consecutiveErrors > 0
      ? Math.min(baseMs * 2 ** consecutiveErrors, 120_000)
      : baseMs;
    const delay = consecutiveErrors > 0
      ? backoff + Math.floor(Math.random() * Math.min(2_000, backoff * 0.1))
      : baseMs;
    timer = setTimeout(() => {
      void poll();
    }, delay);
  }

  async function poll() {
    if (disposed || stopped) return;
    // Single-flight: timer, Refresh, and visibilitychange all funnel here.
    // A hide/show during a pending fetch must not launch a second
    // getOrderStatus (it would run server-side and charge the rate bucket
    // even though the seq guard discards its paint); the in-flight poll's
    // finally already schedules the next one.
    if (refreshing) return;
    const seq = ++fetchSeq;
    refreshing = true;
    errorText = '';
    paint();

    try {
      const res = await fetchStatus(opts.docId, opts.statusToken);
      if (disposed || seq !== fetchSeq) return;
      consecutiveErrors = 0;
      successfulPolls += 1;
      if (res && res.success !== false && typeof res.status === 'string') {
        currentStatus = normalizeOrderStatus(res.status);
        updatedAtMs = typeof res.updatedAtMs === 'number' && res.updatedAtMs > 0 ? res.updatedAtMs : 0;
        if (isTerminalOrderStatus(currentStatus)) {
          stopped = true;
          clearTimer();
        }
      }
    } catch (err) {
      if (disposed || seq !== fetchSeq) return;
      const code = errorCodeOf(err);
      if (code === 'not-found' || code === 'invalid-argument') {
        stopped = true;
        clearTimer();
        errorText = 'Live status is no longer available for this receipt.';
      } else {
        consecutiveErrors += 1;
        errorText = 'Could not reach the kitchen right now. Tap Refresh to try again.';
      }
    } finally {
      if (!disposed && seq === fetchSeq) {
        refreshing = false;
        paint();
        if (!stopped) scheduleNext();
      }
    }
  }

  const onRefresh = () => {
    if (refreshing || stopped) return;
    // A manual tap is an explicit retry: restart the backoff ladder so the
    // next auto-poll keeps the base interval unless this attempt also fails.
    consecutiveErrors = 0;
    clearTimer();
    void poll();
  };

  const onVisibility = () => {
    if (disposed || stopped) return;
    if (document.hidden) {
      clearTimer();
    } else {
      void poll();
    }
  };

  refreshBtn.addEventListener('click', onRefresh);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  paint();
  void poll();

  return () => {
    disposed = true;
    clearTimer();
    refreshBtn.removeEventListener('click', onRefresh);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
  };
}
