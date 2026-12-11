// Runtime error tripwire for the kiosk and staff tablets. Per-screen callable
// failures already surface as snack banners / router load errors, but stray
// promise rejections (boot paths, `void` promises) and runtime errors outside
// those guards used to vanish into the device console — silent degradation on
// the kitchen tablet was undiagnosable after the fact.
//
// REL-2: console-only logging left no post-hoc trace anyone could act on, so
// the last error is now also persisted to `localStorage` (bounded, PII-free:
// page pathname only — never the query string (D4), which could one day
// carry a token — error name/message, source line, timestamp) for the next
// staff visit to surface/inspect. The trail is surfaced read-only on the
// staff sign-in gate (`runtimeErrorBanner`): the kitchen tablet wedging on a
// boot/chunk error used to leave staff staring at a broken board with no
// in-app clue. It still never changes behavior, never throws, and never
// beacons anywhere — a future reporting endpoint can read from here.
// Storage failures (private mode, quota) are swallowed: diagnostics must
// never become a failure mode of their own.
const LAST_RUNTIME_ERROR_KEY = 'luna.lastRuntimeError';
/** Cap persisted entries so a wedged boot loop cannot grow the record. */
const MAX_STORED_RUNTIME_ERRORS = 5;

export interface StoredRuntimeError {
  at: number;
  kind: 'rejection' | 'error';
  page: string;
  message: string;
  source: string;
}

/**
 * Persists one diagnostics entry onto the same bounded, PII-free trail the
 * tripwire uses. Callers outside the tripwire (e.g. App Check activation
 * failures, which are caught locally and must not fail the shop visit) use
 * this to leave an ops-visible trace on the staff gate without changing
 * behavior. Never throws: storage failures stay console-only.
 */
export function recordRuntimeError(entry: StoredRuntimeError): void {
  try {
    const trail = [entry, ...readStoredRuntimeErrors()].slice(0, MAX_STORED_RUNTIME_ERRORS);
    localStorage.setItem(LAST_RUNTIME_ERROR_KEY, JSON.stringify(trail));
  } catch {
    // Storage unavailable (private mode/quota): diagnostics stay console-only.
  }
}

/** Formats an unknown thrown value for the persisted trail (never throws). */
export function errorMessageOf(reason: unknown): string {
  if (reason instanceof Error) return `${reason.name}: ${reason.message}`;
  if (typeof reason === 'string') return reason;
  try {
    return String(reason);
  } catch {
    return 'unknown error';
  }
}

/**
 * Reads the persisted runtime-error trail ([] when absent/unreadable).
 * Exported for tests and the staff-visible surfacing below (D5); the
 * tripwire's own bounded write path reads through it today.
 */
export function readStoredRuntimeErrors(): StoredRuntimeError[] {
  try {
    const raw = localStorage.getItem(LAST_RUNTIME_ERROR_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is StoredRuntimeError =>
        !!e && typeof e === 'object' && typeof (e as StoredRuntimeError).message === 'string',
    );
  } catch {
    return [];
  }
}

/** Drops the persisted trail (staff dismissed the surfacing banner). */
export function clearStoredRuntimeErrors(): void {
  try {
    localStorage.removeItem(LAST_RUNTIME_ERROR_KEY);
  } catch {
    // Storage unavailable (private mode/quota): nothing to clear.
  }
}

const RUNTIME_ERROR_TIME = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/**
 * Builds the dismissible diagnostics banner for the staff sign-in gate:
 * "Last visit hit an error — <page>, <message>, <time>" plus a Dismiss
 * button that clears the trail. Returns null when the trail is empty.
 * Read-only and never throws: a diagnostics surface must not become a
 * failure mode of its own. (The gate is the one staff surface guaranteed
 * to render even when a workspace chunk wedges on boot.)
 */
export function runtimeErrorBanner(): HTMLElement | null {
  try {
    const trail = readStoredRuntimeErrors();
    if (trail.length === 0) return null;
    const latest = trail[0]!;
    const banner = document.createElement('div');
    banner.className = 'login__error login__diag';
    banner.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.className = 'login__diag-text';
    const when = Number.isFinite(latest.at) ? RUNTIME_ERROR_TIME.format(new Date(latest.at)) : '';
    const page = typeof latest.page === 'string' && latest.page ? latest.page : 'this device';
    text.textContent = `Last visit hit an error on ${page} (${when}): ${latest.message}`;
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'login__diag-dismiss';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => {
      clearStoredRuntimeErrors();
      banner.remove();
    });
    banner.append(text, dismiss);
    return banner;
  } catch {
    return null;
  }
}

export function installRuntimeErrorLog(): void {
  // Console keeps the full context (incl. query) for on-device debugging;
  // the persisted trail stores pathname only (D4) via `storedPage`.
  const where = () => `${location.pathname}${location.search}`;
  const storedPage = () => location.pathname;
  window.addEventListener('unhandledrejection', (e) => {
    console.error(`[luna] unhandled rejection on ${where()}`, e.reason);
    recordRuntimeError({
      at: Date.now(),
      kind: 'rejection',
      page: storedPage(),
      message: errorMessageOf(e.reason),
      source: '',
    });
  });
  window.addEventListener('error', (e) => {
    const source = e.filename ? `${e.filename}:${e.lineno}` : '';
    console.error(`[luna] runtime error on ${where()}`, e.message, source);
    recordRuntimeError({
      at: Date.now(),
      kind: 'error',
      page: storedPage(),
      message: String(e.message || 'runtime error'),
      source,
    });
  });
}
