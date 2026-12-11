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
// staff visit to surface/inspect. It still never changes behavior, never
// throws, and never beacons anywhere — a future reporting endpoint can read
// from here. Storage failures (private mode, quota) are swallowed:
// diagnostics must never become a failure mode of their own.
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
 * Reads the persisted runtime-error trail ([] when absent/unreadable).
 * Exported for tests and a future staff-visible surfacing surface (D5);
 * the tripwire's own bounded write path reads through it today.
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

function errorMessageOf(reason: unknown): string {
  if (reason instanceof Error) return `${reason.name}: ${reason.message}`;
  if (typeof reason === 'string') return reason;
  try {
    return String(reason);
  } catch {
    return 'unknown error';
  }
}

function recordRuntimeError(entry: StoredRuntimeError): void {
  try {
    const trail = [entry, ...readStoredRuntimeErrors()].slice(0, MAX_STORED_RUNTIME_ERRORS);
    localStorage.setItem(LAST_RUNTIME_ERROR_KEY, JSON.stringify(trail));
  } catch {
    // Storage unavailable (private mode/quota): diagnostics stay console-only.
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
