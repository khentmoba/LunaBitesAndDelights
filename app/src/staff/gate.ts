// Every staff screen sits behind the sign-in gate until the session is staff.
import { cart } from '../kiosk/cart.ts';
import { DRAFT, PENDING, RECEIPT, save } from '../kiosk/handoff.ts';
import { hasStoredStaffUser } from '../kiosk/staff-hint.ts';
import { clearStaffCaches } from './cache.ts';
import { mountLogin } from './login.ts';
import { syncStaffRole } from './nav.ts';
import { startRouter, stopRouter } from './router.ts';
import { cachedStaff, currentStaff, watchStaff, type Staff } from './session.ts';
import { closeAllDialogs } from './ui.ts';

let swRegistered = false;

/** Registers the staff PWA service worker immediately if load already fired, else on load. */
export function registerStaffServiceWorker(
  win: Pick<Window, 'addEventListener'> = window,
  doc: Pick<Document, 'readyState'> = document,
  nav: { serviceWorker?: { register: (url: string, opts?: { scope?: string }) => Promise<unknown> } } | undefined =
    typeof navigator !== 'undefined' ? navigator : undefined,
): boolean {
  const sw = nav?.serviceWorker;
  if (!sw) return false;
  const register = () => {
    try {
      void sw.register('/staff/sw.js', { scope: '/staff/' }).catch(() => {});
    } catch {
      // Ignore synchronous registration errors so the staff UI still mounts.
    }
  };
  if (doc.readyState === 'complete') register();
  else win.addEventListener('load', register, { once: true });
  return true;
}

/**
 * Runs the staff gate. The workspace mounts on the first frame only when a
 * mirrored staff role exists (a prior verified session), and Firebase Auth
 * plus the token's real role confirm or reject it a moment later — the
 * kitchen never watches a blank page while the SDK loads. A bare snapshot
 * with no matching IndexedDB user does not paint the staff workspace.
 */
export function gate(root: HTMLElement): void {
  if (!swRegistered) {
    swRegistered = registerStaffServiceWorker();
  }
  let shown: 'login' | 'screen' | null = null;
  let disposeLogin: (() => void) | null = null;
  let identity: Staff | null = cachedStaff();
  let authSpoke = false;

  /**
   * Drops the previous operator's leftovers: staff caches, POS cart and
   * checkout draft. With `dropCustomerHandoffs`, also the durable
   * receipt/GCash handoffs — only a real screen→login transition does that
   * (see `show`); a cold arrival preserves those for the customer (B1/D6).
   */
  const leaveScreen = (dropCustomerHandoffs: boolean) => {
    stopRouter();
    // The screen's teardown writes its last payload, so this runs after it.
    clearStaffCaches();
    // A forced expiry (revoked token) reaches here while the manual
    // sign-out buttons do not run, so the POS cart and checkout draft a
    // previous operator left behind must not survive into the next
    // sign-in on this shared tablet. Storage writes are best-effort:
    // a blocked/private-mode store must never wedge the gate teardown.
    try {
      cart.clear();
    } catch {
      // in-memory cart already dropped by the write above may still hold
      // lines; nothing more can be done without storage access.
    }
    save(DRAFT, null);
    if (dropCustomerHandoffs) {
      save(PENDING, null);
      save(RECEIPT, null);
    }
  };

  const show = (want: 'login' | 'screen') => {
    if (want === shown) return;
    // Only a real screen→login transition (logout / forced expiry) drops
    // the customer handoffs. A cold signed-out arrival at /staff/ paints
    // login from `shown === null` and must not wipe a customer's durable
    // receipt/GCash pending the kiosk flow left behind (B1) — but a
    // previous operator's POS cart, draft and staff caches still clear
    // (D6), so nothing inherited survives into the next sign-in.
    const wasScreen = shown === 'screen';
    shown = want;
    closeAllDialogs();
    disposeLogin?.();
    disposeLogin = null;
    document.body.classList.toggle('is-gated', want === 'login');
    if (want === 'screen') {
      startRouter(root, currentStaff);
    } else {
      leaveScreen(wasScreen);
      disposeLogin = mountLogin(root) ?? null;
    }
  };

  // First paint waits for the IndexedDB hint before drawing the workspace
  // from the mirrored snapshot: a revoked/demoted staffer's stale snapshot
  // must not paint before token verification has a chance to answer.
  // `watchStaff` below still confirms or rejects a moment later.
  void hasStoredStaffUser()
    .then((hasStaff) => {
      // A first-paint hint only: once Auth has answered it is authoritative,
      // and a late IndexedDB read must not overrule it.
      if (authSpoke) return;
      if (hasStaff && cachedStaff()) {
        if (shown !== 'screen') show('screen');
      } else if (!hasStaff && shown !== 'login') {
        show('login');
      }
      // `hasStaff && !cachedStaff()` (IDB session, no snapshot): leave the
      // gate undecided — `watchStaff` below paints the screen with the real
      // token-verified identity instead of flashing the login screen first.
    })
    .catch(() => {});

  watchStaff((staff) => {
    authSpoke = true;
    if (!staff) {
      show('login');
      return;
    }
    if (shown !== 'screen') {
      show('screen');
    } else if (identity?.username !== staff.username || identity?.role !== staff.role) {
      // A different staff member is already drawn into the mounted screen's
      // header, and the previous one's orders and notes are in the cache.
      leaveScreen(true);
      startRouter(root, currentStaff);
    }
    identity = staff;
    syncStaffRole(root, staff);
  });
}
