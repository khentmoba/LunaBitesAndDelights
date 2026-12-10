// Location lookups: Nominatim search and
// reverse lookups, a Google Maps browser key, and a best-effort browser position.
import { waitForLookupSlot } from './lookup-spacing.ts';
import { sliceCodeUnits } from './order.ts';
// Soft Philippines bias (no bounded=1): same-name places like "Magallanes"
// resolve to the PH one first, but ordering for family elsewhere in PH still works.
const SEARCH = 'https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=5&countrycodes=ph&viewbox=125.2,9.4,125.9,8.7';
const REVERSE = 'https://nominatim.openstreetmap.org/reverse?format=json&zoom=18&addressdetails=1';

/** Empty when no Google Maps key was built in; the map then shows no tiles. */
export const mapsKey = import.meta.env?.PUBLIC_GOOGLE_MAPS_KEY ?? '';

/** What the map page says when the browser cannot or will not report a position. */
export const LOCATION_UNAVAILABLE_MESSAGE = 'Location unavailable. Drag the map to set your pin.';
/** The same failure when no map is painted (missing/rejected key): only search can set the pin. */
export const LOCATION_UNAVAILABLE_SEARCH_MESSAGE = 'Location unavailable. Search your street to set your pin.';

type Address = Record<string, string | undefined>;

export interface Place {
  lat: string;
  lon: string;
  display_name?: string;
  address?: Address;
}

/** 'road, suburb, city' from a Nominatim address object. */
export function shortAddress(address: Address | undefined): string {
  if (!address) return '';
  const parts: string[] = [];
  if (address.road) parts.push(address.road);
  if (address.suburb) parts.push(address.suburb);
  const city = address.city ?? address.town ?? address.village;
  if (city) parts.push(city);
  if (address.state && parts.length < 2) parts.push(address.state);
  return parts.join(', ');
}

export function combineSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const noop = () => {};
  if (typeof AbortSignal.timeout === 'function') {
    const timeout = AbortSignal.timeout(timeoutMs);
    if (!signal) return { signal: timeout, cleanup: noop };
    if (typeof AbortSignal.any === 'function') {
      return { signal: AbortSignal.any([signal, timeout]), cleanup: noop };
    }
  }
  // Older browsers: keep both the caller's abort and our deadline, and clear
  // the timer + listener as soon as the fetch settles so successful lookups
  // never leave dangling 8-second timers behind.
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  const cleanup = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  };
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  controller.signal.addEventListener('abort', cleanup, { once: true });
  return { signal: controller.signal, cleanup };
}

const MAX_GEO_CACHE = 100;
/** Entries older than this are re-fetched (mirrors the staff cache TTL
 * pattern): a corrected result must not serve stale indefinitely in a long
 * map-page session. */
export const GEO_CACHE_TTL_MS = 10 * 60 * 1000;
interface GeoCacheEntry<V> {
  value: V;
  expiresAt: number;
}
const reverseCache = new Map<string, GeoCacheEntry<{ full: string; short: string }>>();
const searchCache = new Map<string, GeoCacheEntry<Place[]>>();

/** True-LRU get: a hit re-inserts the entry so frequently-used lookups are
 * not evicted ahead of rarely-used ones (insertion order alone is not LRU). */
function cacheGet<V>(map: Map<string, GeoCacheEntry<V>>, k: string): V | undefined {
  const entry = map.get(k);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    map.delete(k);
    return undefined;
  }
  map.delete(k);
  map.set(k, entry);
  return entry.value;
}

function cacheSet<V>(map: Map<string, GeoCacheEntry<V>>, k: string, v: V): void {
  if (map.size >= MAX_GEO_CACHE) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(k, { value: v, expiresAt: Date.now() + GEO_CACHE_TTL_MS });
}

/** Full and short display strings, both empty on failure. Bad coordinates return empty instead of throwing. */
export async function reverseGeocode(lat: number, lng: number, signal?: AbortSignal): Promise<{ full: string; short: string }> {
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { full: '', short: '' };
  }
  const cacheKey = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  const cached = cacheGet(reverseCache, cacheKey);
  if (cached) return cached;
  if (signal?.aborted) return { full: '', short: '' };
  let cleanup = () => {};
  try {
    if (!(await waitForLookupSlot(signal))) return { full: '', short: '' };
    const combined = combineSignal(signal, 8_000);
    cleanup = combined.cleanup;
    const res = await fetch(`${REVERSE}&lat=${lat}&lon=${lng}`, {
      headers: { 'Accept-Language': 'en' },
      signal: combined.signal,
    });
    if (!res.ok) return { full: '', short: '' };
    const data = (await res.json()) as { display_name?: string; address?: Address };
    const result = { full: sliceCodeUnits(data.display_name ?? `${lat}, ${lng}`, 300), short: sliceCodeUnits(shortAddress(data.address), 300) };
    if (result.full) cacheSet(reverseCache, cacheKey, result);
    return result;
  } catch {
    return { full: '', short: '' };
  } finally {
    cleanup();
  }
}

/** Raw Nominatim results, [] on failure. */
export async function searchAddress(query: string, signal?: AbortSignal): Promise<Place[]> {
  const cacheKey = query.trim().toLowerCase();
  const cached = cacheGet(searchCache, cacheKey);
  if (cached) return cached;
  if (signal?.aborted) return [];
  let cleanup = () => {};
  try {
    if (!(await waitForLookupSlot(signal))) return [];
    const combined = combineSignal(signal, 8_000);
    cleanup = combined.cleanup;
    const res = await fetch(`${SEARCH}&q=${encodeURIComponent(query)}`, {
      headers: { 'Accept-Language': 'en' },
      signal: combined.signal,
    });
    if (!res.ok) return [];
    const data: unknown = await res.json();
    const places = Array.isArray(data) ? (data as Place[]) : [];
    cacheSet(searchCache, cacheKey, places);
    return places;
  } catch {
    return [];
  } finally {
    cleanup();
  }
}

/** The browser's position, or null when it is unavailable, denied or slow. */
export function currentPosition(): Promise<{ lat: number; lng: number } | null> {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => resolve(null), 12_000);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        clearTimeout(timer);
        resolve({ lat: p.coords.latitude, lng: p.coords.longitude });
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 },
    );
  });
}

export interface PendingLookupState {
  searchTimer: number;
  addressTimer: number;
  searchAbort: AbortController | null;
  reverseAbort: AbortController | null;
}

/** Cancels pending map geocode timers and aborts in-flight lookup requests. */
export function disposePendingLookups(
  state: PendingLookupState,
  clearFn: (id: number) => void = clearTimeout,
): void {
  if (state.searchTimer) {
    clearFn(state.searchTimer);
    state.searchTimer = 0;
  }
  if (state.addressTimer) {
    clearFn(state.addressTimer);
    state.addressTimer = 0;
  }
  state.searchAbort?.abort();
  state.searchAbort = null;
  state.reverseAbort?.abort();
  state.reverseAbort = null;
}

export interface MapMoveGuard {
  beginProgrammaticMove(): void;
  onDragStart(): boolean;
  onCenterChanged(): boolean;
  onIdle(): boolean;
}

/** Returns whether moving the map to `(targetLat, targetLng, targetZoom)` will actually change viewport state. */
export function mapViewportDiffers(
  currentCenter: { lat: number; lng: number } | null | undefined,
  currentZoom: number | null | undefined,
  targetLat: number,
  targetLng: number,
  targetZoom: number,
): { centerChanged: boolean; zoomChanged: boolean } {
  const centerChanged =
    !currentCenter ||
    Math.abs(currentCenter.lat - targetLat) >= 1e-6 ||
    Math.abs(currentCenter.lng - targetLng) >= 1e-6;
  const zoomChanged = currentZoom !== targetZoom;
  return { centerChanged, zoomChanged };
}

/**
 * Tracks programmatic map moves without a fixed wall-clock timer:
 * - `center_changed` is ignored while a programmatic move is settling.
 * - `dragstart` immediately ends the programmatic phase so an early drag is never dropped.
 * - `idle` clears the programmatic phase on first settle and triggers geocoding only on user moves.
 */
export function createMapMoveGuard(): MapMoveGuard {
  let programmatic = false;
  return {
    beginProgrammaticMove() {
      programmatic = true;
    },
    onDragStart() {
      programmatic = false;
      return true;
    },
    onCenterChanged() {
      return !programmatic;
    },
    onIdle() {
      if (programmatic) {
        programmatic = false;
        return false;
      }
      return true;
    },
  };
}
