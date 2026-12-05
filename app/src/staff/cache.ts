// Last-drawn payload per staff screen. The workspace router keeps one document
// alive, so memory alone already makes a revisit instant; the bounded
// sessionStorage mirror also covers a reload, which is what a kitchen tablet
// does when it wakes up.
const MIRROR_PREFIX = 'luna.staff.cache.';
/** Bigger than this and the payload stays in memory only: sessionStorage is ~5 MB. */
const MIRROR_MAX_BYTES = 256 * 1024;

const memory = new Map<string, unknown>();

function readMirror(key: string): unknown {
  try {
    const raw = sessionStorage.getItem(MIRROR_PREFIX + key);
    return raw === null ? undefined : (JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

/** The last payload drawn for `key`, or null when this tab has not drawn one. */
export function peekCache<T>(key: string): T | null {
  if (memory.has(key)) return memory.get(key) as T;
  const mirrored = readMirror(key);
  if (mirrored === undefined) return null;
  memory.set(key, mirrored);
  return mirrored as T;
}

/** Records the payload a screen just drew, so the next visit can paint it. */
export function writeCache<T>(key: string, value: T): void {
  memory.set(key, value);
  try {
    const raw = JSON.stringify(value);
    if (raw.length <= MIRROR_MAX_BYTES) sessionStorage.setItem(MIRROR_PREFIX + key, raw);
    else sessionStorage.removeItem(MIRROR_PREFIX + key);
  } catch {
    try {
      sessionStorage.removeItem(MIRROR_PREFIX + key);
    } catch {
      // No storage at all (private mode): memory still carries the shift.
    }
  }
}

/** Drops every cached payload, e.g. when the staff session ends. */
export function clearStaffCaches(): void {
  memory.clear();
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i -= 1) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(MIRROR_PREFIX)) sessionStorage.removeItem(key);
    }
  } catch {
    // Nothing cached to clear.
  }
}
