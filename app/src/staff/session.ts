// Session: a staff member is a Firebase user
// minted by the verifyStaff callable (uid `staff_<username>`) whose token
// carries a `role` claim the rules accept. Anyone else is a customer.
import { clearStaffCaches } from './cache.ts';
import { firebaseAuth } from '../kiosk/firebase.ts';
import { staffUsernameFor } from '../kiosk/staff-hint.ts';

export { hasStoredStaffUser, staffUsernameFor } from '../kiosk/staff-hint.ts';

export type StaffRole = 'admin' | 'staff';

export interface Staff {
  username: string;
  role: StaffRole;
  isAdmin: boolean;
}

/** The role from token claims if firestore.rules treats it as staff. */
export function staffRoleFor(claims: Record<string, unknown> | undefined): StaffRole | null {
  const role = claims?.role;
  return role === 'admin' || role === 'staff' ? role : null;
}

/** Decides how to handle a getIdTokenResult() error without wiping offline sessions. */
export function tokenErrorAction(code: string, hasMatchingCurrent: boolean): 'keep' | 'defer' | 'logout' {
  if (code === 'auth/network-request-failed') {
    return hasMatchingCurrent ? 'keep' : 'defer';
  }
  return 'logout';
}

const make = (username: string, role: StaffRole): Staff => ({
  username,
  role,
  // Role claim only: the username alone must never grant admin UI — a
  // demoted `admin` account with a staff token would otherwise still
  // paint ADMIN badges here even though the server enforces the claim.
  isAdmin: role === 'admin',
});

// The last role the token confirmed, mirrored to localStorage so the gate can
// mount the workspace on the first frame instead of waiting for Firebase Auth
// to read IndexedDB and refresh the token. It only decides what to draw: the
// rules and every callable still check the real session server-side.
const SNAPSHOT_KEY = 'luna.staff.session';

export function cachedStaff(): Staff | null {
  try {
    const raw = localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { username?: unknown; role?: unknown };
    if (typeof parsed?.username !== 'string' || !parsed.username) return null;
    const role = staffRoleFor({ role: parsed.role });
    return role ? make(parsed.username, role) : null;
  } catch {
    return null;
  }
}

function rememberSnapshot(staff: Staff | null): void {
  try {
    if (staff) localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({ username: staff.username, role: staff.role }));
    else localStorage.removeItem(SNAPSHOT_KEY);
  } catch {
    // Private mode or a full quota: the gate just waits for Auth as before.
  }
}

type Listener = (staff: Staff | null) => void;
const listeners = new Set<Listener>();
let current: Staff | null | undefined;
/** Username whose token claims actually verified; the mirrored snapshot in `current` does not count. */
let verifiedUsername: string | null = null;
let bound = false;
let authSeq = 0;
let deferredRetryCleanup: (() => void) | null = null;

function clearDeferredRetry() {
  deferredRetryCleanup?.();
  deferredRetryCleanup = null;
}

function emit(next: Staff | null) {
  if (!next) verifiedUsername = null;
  if (current === next || (current && next && current.username === next.username && current.role === next.role)) return;
  current = next;
  rememberSnapshot(next);
  for (const fn of listeners) fn(next);
}

async function bind() {
  if (bound) return;
  bound = true;
  const [auth, { onAuthStateChanged }] = await Promise.all([firebaseAuth(), import('firebase/auth')]);
  const verifyUser = (user: import('firebase/auth').User, seq: number, retryAttempt = 0) => {
    const username = staffUsernameFor(user.uid);
    if (!username) {
      emit(null);
      return;
    }
    user
      .getIdTokenResult()
      .then((token) => {
        if (seq !== authSeq) return;
        const role = staffRoleFor(token.claims);
        if (!role) void logout();
        else {
          verifiedUsername = username;
          emit(make(username, role));
        }
      })
      .catch((e: unknown) => {
        if (seq !== authSeq) return;
        console.warn('Staff token verification failed', e);
        const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : '';
        // Only a token-verified session counts as "matching current": the
        // mirrored snapshot emitted by an earlier defer must not turn the
        // next retry into 'keep' and stop deferred verification for good.
        const action = tokenErrorAction(code, verifiedUsername === username);
        if (action === 'keep') return;
        if (action === 'defer') {
          // Cold load offline: keep painting from the mirrored snapshot when
          // it names this same staff user instead of emitting null, which
          // flashes the login gate and wipes the snapshot the next load
          // paints from. The deferred retry below still verifies for real.
          const preserved = current?.username === username ? current : cachedStaff();
          if (preserved && preserved.username === username) emit(preserved);
          else emit(null);
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            clearDeferredRetry();
            const retryNow = () => {
              clearDeferredRetry();
              if (seq !== authSeq) return;
              const liveUser = auth.currentUser;
              if (liveUser && liveUser.uid === user.uid) {
                verifyUser(liveUser, seq, retryAttempt + 1);
              }
            };
            const onVisibility = () => {
              if (typeof document !== 'undefined' && document.visibilityState === 'visible') retryNow();
            };
            const delayMs = Math.min(30_000, 5_000 * Math.pow(2, Math.min(retryAttempt, 3)));
            const timer = typeof window.setTimeout === 'function' ? window.setTimeout(retryNow, delayMs) : 0;
            window.addEventListener('online', retryNow, { once: true });
            if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
              document.addEventListener('visibilitychange', onVisibility);
            }
            deferredRetryCleanup = () => {
              if (timer && typeof window.clearTimeout === 'function') window.clearTimeout(timer);
              window.removeEventListener('online', retryNow);
              if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                document.removeEventListener('visibilitychange', onVisibility);
              }
            };
          }
          return;
        }
        void logout();
      });
  };
  onAuthStateChanged(auth, (user) => {
    clearDeferredRetry();
    const seq = ++authSeq;
    if (!user) {
      emit(null);
      return;
    }
    verifyUser(user, seq);
  });
}

/** Calls `fn` now with the session once known, and on every change. */
export function watchStaff(fn: Listener): () => void {
  listeners.add(fn);
  if (current !== undefined) fn(current);
  bind().catch((e: unknown) => {
    bound = false;
    console.warn('Staff session unavailable', e);
    emit(null);
  });
  return () => listeners.delete(fn);
}

export const currentStaff = (): Staff | null => current ?? cachedStaff();

/** Ends the Firebase staff session too (custom token from verifyStaff). */
export async function logout(): Promise<void> {
  clearDeferredRetry();
  authSeq++;
  emit(null);
  clearStaffCaches();
  try {
    const [auth, { signOut }] = await Promise.all([firebaseAuth(), import('firebase/auth')]);
    await signOut(auth);
  } catch {
    // Already signed out or offline: the session is gone either way.
  }
}

/** verifyStaff's custom token, signed in. */
export async function signInWithToken(token: string): Promise<void> {
  const [auth, { signInWithCustomToken }] = await Promise.all([firebaseAuth(), import('firebase/auth')]);
  await signInWithCustomToken(auth, token);
}

/** A callable's error code and message, or null when it is not a callable error. */
export function fnError(e: unknown): { code: string; message: string } | null {
  if (!e || typeof e !== 'object' || !('code' in e)) return null;
  const code = String((e as { code: unknown }).code).replace(/^functions\//, '');
  const message = (e as { message?: unknown }).message;
  return { code, message: typeof message === 'string' && message ? message : code };
}

export const isAuthCode = (code: string): boolean => code === 'unauthenticated' || code === 'permission-denied';

