// Inactivity watcher: after two idle minutes (default), warn for 15 seconds,
// then clear the order and go back to the splash. Personal-phone checkout
// pages pass a longer window (B-1): most customers order on their own phone
// (PRODUCT.md), where a 2-minute foreground-idle wipe destroys a live order.
import { cart } from './cart.ts';
import { DRAFT, PENDING, RECEIPT, save } from './handoff.ts';
import { kioskSession } from './session.ts';

// Default idle window (2 min). Pages pass an explicit longer window where the
// customer is on their own device (checkout 15 min, GCash 5 min, receipts
// 30 min); the short default still guards shared-device/menu browsing.
export const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
const TIMEOUT_MS = DEFAULT_IDLE_TIMEOUT_MS;
const COUNTDOWN_S = 15;
// Modal-busy retry cap (audit 2026-12-13): while a fee/item sheet stays
// open, warn() re-arms after showModal() throws InvalidStateError. Uncapped,
// that is a 1Hz throw loop for as long as staff leave the other dialog
// open. Cap the attempts with backoff, then fall back to the main idle
// timer so the next idle window retries from scratch.
const WARN_RETRY_MAX_ATTEMPTS = 5;
const WARN_RETRY_BASE_MS = 1000;
const WARN_RETRY_MAX_MS = 4000;
let kioskSwRegistered = false;

export function registerKioskServiceWorker(): void {
  if (kioskSwRegistered || typeof navigator === 'undefined') return;
  const sw = navigator.serviceWorker;
  if (!sw) return;
  kioskSwRegistered = true;
  const register = () => {
    try {
      void sw.register('/kiosk/kiosk-sw.js', { scope: '/kiosk/' }).catch(() => {});
    } catch {
      // Ignore synchronous registration errors so kiosk UI still works.
    }
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

export function resetKiosk(): void {
  cart.clear();
  kioskSession.reset();
  save(DRAFT, null);
  save(PENDING, null);
  save(RECEIPT, null);
  location.replace('/kiosk/');
}

export interface WatchInactivityOptions {
  pauseWhenHidden?: boolean;
}

export function watchInactivity(timeoutMs: number = TIMEOUT_MS, options: WatchInactivityOptions = {}): () => void {
  registerKioskServiceWorker();
  const { pauseWhenHidden = false } = options;
  const dialog = document.createElement('dialog');
  dialog.className = 'idle';
  dialog.setAttribute('aria-labelledby', 'idle-title');
  dialog.innerHTML = `<h2 class="idle__title" id="idle-title">ARE YOU STILL THERE?</h2>
<p class="idle__body">This kiosk will automatically reset to the main screen in:</p>
<div class="idle__count" aria-live="polite" data-idle-count>${COUNTDOWN_S}</div>
<button type="button" class="btn-filled" data-idle-stay>YES, I AM HERE</button>`;
  document.body.append(dialog);
  const count = dialog.querySelector<HTMLElement>('[data-idle-count]')!;
  const stayButton = dialog.querySelector<HTMLElement>('[data-idle-stay]')!;

  let idle = 0;
  let tick = 0;
  let lastArmed = 0;
  // True while `idle` holds warn()'s 1s modal-busy retry (showModal() threw
  // because another dialog is open) rather than the main idle timer.
  // Activity must cancel the retry even inside the 1s arm throttle below —
  // but ONLY the retry: pre-clearing unconditionally would disarm the main
  // timer on any throttled activity burst and the wipe would never fire
  // (review round 1, D1).
  let retryPending = false;
  const arm = (force = false) => {
    if (dialog.open) return;
    if (pauseWhenHidden && document.hidden) {
      clearTimeout(idle);
      idle = 0;
      retryPending = false;
      return;
    }
    if (retryPending) {
      clearTimeout(idle);
      idle = 0;
      retryPending = false;
    }
    const now = Date.now();
    if (!force && now - lastArmed < 1000) return;
    lastArmed = now;
    clearTimeout(idle);
    idle = window.setTimeout(warn, timeoutMs);
  };
  const warn = (retryAttempt = 0) => {
    if (dialog.open || (pauseWhenHidden && document.hidden)) return;
    clearInterval(tick);
    let left = COUNTDOWN_S;
    count.textContent = String(left);
    try {
      dialog.showModal();
    } catch {
      // Another modal (fee sheet, item sheet) is already open: showModal()
      // throws InvalidStateError. Do not die here — re-arm a short retry so
      // the reset prompt appears once the other dialog closes (activity
      // also re-arms via onActivity). Mirrors fee-sheet.ts's guard. The
      // attempt count rides in as `retryAttempt` so it survives the
      // re-entry (a closure counter reset per catch would never cap).
      if (retryAttempt >= WARN_RETRY_MAX_ATTEMPTS) {
        // Cap reached: stop the 1Hz throw loop and re-arm the main idle
        // timer. The next idle window retries showModal() from scratch,
        // and any activity cancels the retry via arm() above.
        retryPending = false;
        idle = window.setTimeout(() => warn(0), timeoutMs);
        tick = 0;
        return;
      }
      retryPending = true;
      const delay = Math.min(WARN_RETRY_BASE_MS * 2 ** retryAttempt, WARN_RETRY_MAX_MS);
      idle = window.setTimeout(() => { idle = 0; retryPending = false; warn(retryAttempt + 1); }, delay);
      tick = 0;
      return;
    }
    tick = window.setInterval(() => {
      if (left > 1) count.textContent = String(--left);
      else {
        clearInterval(tick);
        tick = 0;
        dialog.close();
        resetKiosk();
      }
    }, 1000);
  };
  const onCancel = (e: Event) => e.preventDefault();
  const onStay = () => {
    clearInterval(tick);
    tick = 0;
    dialog.close();
    arm(true);
  };
  dialog.addEventListener('cancel', onCancel);
  stayButton.addEventListener('click', onStay);
  const onActivity = () => arm(false);
  for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const) {
    window.addEventListener(type, onActivity, { passive: true });
  }
  const onVisibility = () => {
    if (document.hidden) {
      clearTimeout(idle);
      idle = 0;
      retryPending = false;
      clearInterval(tick);
      tick = 0;
      if (dialog.open) dialog.close();
    } else {
      arm(true);
    }
  };
  if (pauseWhenHidden) {
    document.addEventListener('visibilitychange', onVisibility);
  }
  const onPageHide = () => {
    clearTimeout(idle);
    idle = 0;
    retryPending = false;
    clearInterval(tick);
    tick = 0;
    if (dialog.open) dialog.close();
  };
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) arm(true);
  };
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  arm(true);

  return () => {
    clearTimeout(idle);
    idle = 0;
    clearInterval(tick);
    tick = 0;
    for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const) {
      window.removeEventListener(type, onActivity);
    }
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    dialog.removeEventListener('cancel', onCancel);
    stayButton.removeEventListener('click', onStay);
    if (dialog.open) dialog.close();
    dialog.remove();
  };
}

/** Navigator.pop: back to the previous kiosk page, else to the given one. */
export function popTo(fallback: string): void {
  let ref: URL | null = null;
  if (document.referrer) {
    try {
      ref = new URL(document.referrer);
    } catch {
      ref = null;
    }
  }
  if (ref && ref.origin === location.origin && ref.pathname.startsWith('/kiosk') && history.length > 1) history.back();
  else location.assign(fallback);
}
