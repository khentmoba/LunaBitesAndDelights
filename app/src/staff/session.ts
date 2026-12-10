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

/**
 * How long a mirrored snapshot may paint the workspace before the gate must
 * wait for a real token verification. Mirrors the durable-receipt TTL pattern
 * (app/src/kiosk/handoff.ts): a months-old snapshot from a revoked or demoted
 * staffer (or a shared tablet) must not keep painting the staff workspace on
 * first frame. Server enforcement is unaffected either way; this bounds the
 * trust/UX leak and the doomed fetches screens gated on getStaff() would fire.
 */
export const SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How far a mirrored timestamp may sit ahead of the device clock before it
 * counts as implausible. Without this a future `at` (clock set back,
 * hand-edited storage) yields a negative age that never trips the TTL test,
 * so the snapshot could paint the workspace indefinitely.
 */
export const SNAPSHOT_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** One mirrored snapshot with its verification time (0 when unverified). */
export interface StaffSnapshot {
  staff: Staff;
  /** When the token last verified this snapshot; 0 marks an unverified preserve. */
  at: number;
}

export function cachedStaffSnapshot(): StaffSnapshot | null {
  try {
    const raw = localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { username?: unknown; role?: unknown; at?: unknown };
    // Legacy snapshots (no `at`) and stale ones read as absent, so the gate
    // waits for Auth to verify a live token instead of painting from an
    // unverifiable record. Expired entries are dropped so they cannot
    // resurface if the clock moves.
    const ageMs = typeof parsed?.at === 'number' && Number.isFinite(parsed.at) ? Date.now() - parsed.at : NaN;
    if (!Number.isFinite(ageMs) || ageMs < -SNAPSHOT_MAX_FUTURE_SKEW_MS || ageMs > SNAPSHOT_TTL_MS) {
      localStorage.removeItem(SNAPSHOT_KEY);
      return null;
    }
    if (typeof parsed?.username !== 'string' || !parsed.username) return null;
    const role = staffRoleFor({ role: parsed.role });
    // `parsed.at` passed the finite-number check above (via ageMs); narrow
    // it explicitly for the return type.
    const verifiedAt = typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : 0;
    return role ? { staff: make(parsed.username, role), at: verifiedAt } : null;
  } catch {
    return null;
  }
}

export function cachedStaff(): Staff | null {
  return cachedStaffSnapshot()?.staff ?? null;
}

/**
 * Mirrors `staff` to localStorage. Only token-verified emits pass a real
 * freshness timestamp; preserved (unverified) emits carry the snapshot's
 * original `at` so the TTL measures time since last verification, never
 * time since last paint (review R1 D1). A preserved emit with no prior
 * snapshot writes `at: 0`, which reads as absent on the next cold load.
 */
export function rememberSnapshot(staff: Staff | null, at: number): void {
  try {
    if (staff) localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({ username: staff.username, role: staff.role, at }));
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

/**
 * Emits the next session state. `verified` marks a token-confirmed value:
 * only verified emits refresh the snapshot timestamp, while preserved emits
 * keep the stored value's original `at`. A verified re-emit of the same
 * username/role still refreshes freshness even though listeners are not
 * notified again (review R1 D1).
 */
function emit(next: Staff | null, opts: { verified?: boolean } = {}) {
  if (!next) verifiedUsername = null;
  const same = current === next || Boolean(current && next && current.username === next.username && current.role === next.role);
  if (opts.verified && next) rememberSnapshot(next, Date.now());
  if (same) return;
  current = next;
  if (!opts.verified) {
    // Preserve the stored snapshot's original verification time instead of
    // sliding the TTL forward on every unverified paint.
    const stored = next ? cachedStaffSnapshot() : null;
    rememberSnapshot(next, stored?.at ?? 0);
  }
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
          emit(make(username, role), { verified: true });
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

/** Bounded backoff delays for retrying a failed `bind()` while listeners remain. */
const BIND_RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;
let bindRetryTimer: ReturnType<typeof setTimeout> | null = null;
let bindRetryAttempt = 0;

function clearBindRetry() {
  if (bindRetryTimer !== null) {
    clearTimeout(bindRetryTimer);
    bindRetryTimer = null;
  }
}

/**
 * Binds the auth listener, retrying transient failures (e.g. a chunk that
 * failed to load while the tablet booted offline) with bounded-then-capped
 * backoff. Emitting `null` on the first failure would strand the gate on
 * the login screen and wipe the offline snapshot, so failures paint the
 * preserved snapshot (or null) while retries continue indefinitely at the
 * capped delay for as long as listeners remain.
 */
function bindWithRetry(): void {
  bind().then(() => {
    bindRetryAttempt = 0;
  }).catch((e: unknown) => {
    bound = false;
    console.warn('Staff session unavailable', e);
    if (listeners.size === 0) return;
    const ladderDelay = BIND_RETRY_DELAYS_MS[bindRetryAttempt];
    if (ladderDelay === undefined) {
      // Backoff ladder exhausted. Keep retrying at the capped last delay
      // while listeners remain instead of stopping after ~17s: a tablet
      // that boots offline slowly must recover on its own. The counter
      // stays parked at the last rung so the cadence caps at 10s rather
      // than cycling back to 2s (review round 1, D5); it resets only on a
      // successful bind or when the last listener unmounts (watchStaff
      // cleanup), so a fresh mount after a full unmount still restarts the
      // ladder from the top (F5).
      bindRetryAttempt = BIND_RETRY_DELAYS_MS.length - 1;
      const preserved = current === undefined ? cachedStaff() : current;
      if (preserved) emit(preserved);
      else emit(null);
    }
    const cappedRetry = BIND_RETRY_DELAYS_MS[BIND_RETRY_DELAYS_MS.length - 1]!;
    clearBindRetry();
    if (ladderDelay !== undefined) bindRetryAttempt += 1;
    bindRetryTimer = setTimeout(() => {
      bindRetryTimer = null;
      if (listeners.size > 0) bindWithRetry();
    }, ladderDelay ?? cappedRetry);
  });
}

/** Calls `fn` now with the session once known, and on every change. */
export function watchStaff(fn: Listener): () => void {
  listeners.add(fn);
  if (current !== undefined) fn(current);
  if (!bound && bindRetryTimer === null) bindWithRetry();
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) {
      clearBindRetry();
      bindRetryAttempt = 0;
    }
  };
}

export const currentStaff = (): Staff | null => (current === undefined ? cachedStaff() : current);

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

