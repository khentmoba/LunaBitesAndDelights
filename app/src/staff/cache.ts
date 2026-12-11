// Last-drawn payload per staff screen. The workspace router keeps one document
// alive, so memory alone already makes a revisit instant; the bounded
// sessionStorage mirror also covers a reload, which is what a kitchen tablet
// does when it wakes up.
//
// Entries carry a write timestamp and expire: a tab left open across midnight
// (or reopened days later) must not paint yesterday's payload as today's/live
// data while its refresh is still in flight. Cached paint is an optimisation
// only — every screen refetches after painting.
const MIRROR_PREFIX = 'luna.staff.cache.';
/** Bigger than this and the payload stays in memory only: sessionStorage is ~5 MB. */
const MIRROR_MAX_BYTES = 256 * 1024;
/** Default paint-from-cache window. Screens with a longer safe window pass their own. */
export const STAFF_CACHE_TTL_MS = 5 * 60 * 1000;

interface CacheEntry<T> {
  __lunaCacheAt: number;
  data: T;
}

const memory = new Map<string, CacheEntry<unknown>>();

function isCacheEntry(value: unknown): value is CacheEntry<unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Partial<CacheEntry<unknown>>;
  return typeof entry.__lunaCacheAt === 'number' && Number.isFinite(entry.__lunaCacheAt) && 'data' in entry;
}

function readMirror(key: string): CacheEntry<unknown> | undefined {
  try {
    const raw = sessionStorage.getItem(MIRROR_PREFIX + key);
    if (raw === null) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    // Pre-TTL entries have no timestamp; treat them as expired rather than live.
    return isCacheEntry(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function dropEntry(key: string): void {
  memory.delete(key);
  try {
    sessionStorage.removeItem(MIRROR_PREFIX + key);
  } catch {
    // Nothing to drop.
  }
}

/**
 * Sweeps entries past every screen's paint window. Expiry was only checked
 * when a key was re-read, so date-scoped keys (`dashboard:2026-12-01`,
 * `analytics:2026-11`) accumulated in memory and sessionStorage forever on
 * a long-lived tablet. Runs on write (the key count is a handful of
 * screens x days). `kds-board` is swept against its own 6h peek window
 * instead of the 5min default, so the offline paint it exists for is kept
 * without exempting it from bounding entirely.
 */
const KDS_BOARD_TTL_MS = 6 * 60 * 60 * 1000;
function pruneWindowMs(key: string): number {
  return key === 'kds-board' ? KDS_BOARD_TTL_MS : STAFF_CACHE_TTL_MS;
}
function pruneExpired(): void {
  const now = Date.now();
  for (const [key, entry] of [...memory]) {
    const ageMs = now - entry.__lunaCacheAt;
    if (ageMs < 0 || ageMs > pruneWindowMs(key)) dropEntry(key);
  }
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i -= 1) {
      const key = sessionStorage.key(i);
      if (!key?.startsWith(MIRROR_PREFIX)) continue;
      const bare = key.slice(MIRROR_PREFIX.length);
      if (memory.has(bare)) continue;
      const entry = readMirror(bare);
      const ageMs = entry ? now - entry.__lunaCacheAt : NaN;
      if (!entry || ageMs < 0 || ageMs > pruneWindowMs(bare)) dropEntry(bare);
    }
  } catch {
    // No storage at all (private mode): the memory sweep above still ran.
  }
}

/** The last payload drawn for `key` within `maxAgeMs`, or null when absent or stale. */
export function peekCache<T>(key: string, maxAgeMs: number = STAFF_CACHE_TTL_MS): T | null {
  const entry = memory.get(key) ?? readMirror(key);
  if (!entry) return null;
  const ageMs = Date.now() - entry.__lunaCacheAt;
  // A backward device-clock jump yields a negative age; treat future-dated
  // entries as expired rather than fresh indefinitely.
  if (ageMs < 0 || ageMs > maxAgeMs) {
    dropEntry(key);
    return null;
  }
  memory.set(key, entry);
  return entry.data as T;
}

/** Records the payload a screen just drew, so the next visit can paint it. */
export function writeCache<T>(key: string, value: T): void {
  pruneExpired();
  const entry: CacheEntry<T> = { __lunaCacheAt: Date.now(), data: value };
  memory.set(key, entry);
  try {
    const raw = JSON.stringify(entry);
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
