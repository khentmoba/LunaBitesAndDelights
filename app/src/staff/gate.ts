// Every staff screen sits behind the sign-in gate until the session is staff.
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
 * Runs the staff gate. The workspace mounts on the first frame from the
 * mirrored role, and Firebase Auth plus the token's real role confirm or
 * reject it a moment later — the kitchen never watches a blank page while
 * the SDK loads.
 */
export function gate(root: HTMLElement): void {
  if (!swRegistered) {
    swRegistered = registerStaffServiceWorker();
  }
  let shown: 'login' | 'screen' | null = null;
  let disposeLogin: (() => void) | null = null;
  let identity: Staff | null = cachedStaff();
  let authSpoke = false;

  /** Ends the session's screen and drops the payloads it left behind. */
  const leaveScreen = () => {
    stopRouter();
    // The screen's teardown writes its last payload, so this runs after it.
    clearStaffCaches();
  };

  const show = (want: 'login' | 'screen') => {
    if (want === shown) return;
    shown = want;
    closeAllDialogs();
    disposeLogin?.();
    disposeLogin = null;
    document.body.classList.toggle('is-gated', want === 'login');
    if (want === 'screen') {
      startRouter(root, currentStaff);
    } else {
      leaveScreen();
      disposeLogin = mountLogin(root) ?? null;
    }
  };

  if (cachedStaff()) show('screen');

  void hasStoredStaffUser()
    .then((hasStaff) => {
      // A first-paint hint only: once Auth has answered it is authoritative,
      // and a late IndexedDB read must not overrule it.
      if (authSpoke) return;
      if (hasStaff) {
        if (shown !== 'screen') show('screen');
      } else if (shown !== 'login') {
        show('login');
      }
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
      leaveScreen();
      startRouter(root, currentStaff);
    }
    identity = staff;
    syncStaffRole(root, staff);
  });
}
