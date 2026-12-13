// Deep staff callable seam: owns error classification, session-expiry teardown,
// and user-facing failure messages for every authenticated staff action.
import { callFn } from '../kiosk/firebase.ts';
import { fnError, isAuthCode, logout } from './session.ts';

export type StaffCallFailure =
  | { ok: false; kind: 'auth'; code: string; message: string; serverMessage: string }
  | { ok: false; kind: 'rejected'; code: string; message: string }
  | { ok: false; kind: 'offline'; message: string };

export type StaffCallResult<T> = { ok: true; data: T } | StaffCallFailure;

export interface StaffCallOptions {
  /** Per-call deadline in seconds; inherits callFn's 150 s default (the 120 s server-timeout outlive) when omitted. */
  timeoutSecs?: number;
  prefix?: string;
  offline?: string;
  /** Ends the staff session automatically when kind === 'auth'. Defaults to true. */
  logoutOnAuth?: boolean;
  /**
   * Server messages that mean "caller is still signed in" even though the
   * error code is an auth code. Prefer `signedInCodes` (structured);
   * `signedInMessages` is the legacy prose fallback (updateStaffPin's
   * failed-precondition for a wrong current password is matched by code).
   * A matching auth failure is downgraded to 'rejected' — inline message,
   * no sign-out — while every other auth-code failure (unauthenticated,
   * "Session revoked", ...) stays kind 'auth'.
   */
  signedInMessages?: readonly string[];
  /** Structured counterpart of `signedInMessages`: error codes that mean
   * "caller is still signed in" (audit L4). Checked before messages. */
  signedInCodes?: readonly string[];
}

export interface StaffCallDeps {
  invoke?: <T = Record<string, unknown>>(name: string, params?: object, timeoutSecs?: number) => Promise<T>;
  /** Default deadline handed to invoke when an options object omits it (150 s = callFn's default). */
  defaultTimeoutSecs?: number;
  onAuthExpired?: () => void | Promise<void>;
}

export type StaffCaller = <T = Record<string, unknown>>(
  name: string,
  params?: object,
  options?: StaffCallOptions,
) => Promise<StaffCallResult<T>>;

export function classifyStaffError(
  err: unknown,
  options: Pick<StaffCallOptions, 'prefix' | 'offline' | 'logoutOnAuth' | 'signedInMessages' | 'signedInCodes'> = {},
  onAuthExpired: () => void | Promise<void> = () => logout(),
): StaffCallFailure {
  const fe = fnError(err);
  if (!fe) {
    const fallback = options.offline ?? String(err).split('\n')[0] ?? 'Connection error';
    return { ok: false, kind: 'offline', message: fallback };
  }
  // Signed-in allowlist first (review D5): a listed code means "still
  // signed in" regardless of whether it is an auth code — the PIN dialog's
  // `failed-precondition` (wrong current password) is not one, so checking
  // only inside the isAuthCode gate made signedInCodes vestigial. Consume
  // it above the gate: a listed code short-circuits to `rejected` (inline,
  // no sign-out) before any auth classification happens.
  if (options.signedInCodes?.includes(fe.code)) {
    const message = options.prefix ? `${options.prefix}: ${fe.message}` : fe.message;
    return { ok: false, kind: 'rejected', code: fe.code, message };
  }
  if (isAuthCode(fe.code)) {
    const signedIn =
      options.signedInMessages?.some((msg) => msg !== '' && fe.message.includes(msg)) ?? false;
    if (!signedIn) {
      if (options.logoutOnAuth !== false) void onAuthExpired();
      return {
        ok: false,
        kind: 'auth',
        code: fe.code,
        message: `Staff session expired (${fe.code}). Please sign in again.`,
        serverMessage: fe.message,
      };
    }
    // Caller is still signed in (e.g. wrong current password): fall through
    // to the rejected branch so the caller can show the reason inline.
  }
  const message = options.prefix ? `${options.prefix}: ${fe.message}` : fe.message;
  return { ok: false, kind: 'rejected', code: fe.code, message };
}

export function createStaffCaller(deps: StaffCallDeps = {}): StaffCaller {
  const invoke = deps.invoke ?? callFn;
  const onAuthExpired = deps.onAuthExpired ?? (() => logout());
  return async function staffCallImpl<T = Record<string, unknown>>(
    name: string,
    params: object = {},
    options: StaffCallOptions = {},
  ): Promise<StaffCallResult<T>> {
    try {
      const data = await invoke<T>(name, params, options.timeoutSecs ?? deps.defaultTimeoutSecs);
      return { ok: true, data };
    } catch (err) {
      return classifyStaffError(err, options, onAuthExpired);
    }
  };
}

export const staffCall: StaffCaller = createStaffCaller();
