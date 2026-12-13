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

/** Reverse-geocode outcome. `unavailable` means the lookup itself failed
 *  (rate-limit, 5xx, offline, aborted) — distinct from `no-results` (the
 *  service answered but had no address for these coordinates). Callers must
 *  never promote guessed text (raw "lat, lng") into the order's address. */
export type ReverseGeocodeResult =
  | { status: 'ok'; full: string; short: string }
  | { status: 'no-results' | 'unavailable' };

/** Full and short display strings; on failure a discriminated non-ok result.
 *  Bad coordinates report `unavailable` instead of throwing. */
export async function reverseGeocode(lat: number, lng: number, signal?: AbortSignal): Promise<ReverseGeocodeResult> {
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { status: 'unavailable' };
  }
  const cacheKey = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  const cached = cacheGet(reverseCache, cacheKey);
  if (cached) return { status: 'ok', full: cached.full, short: cached.short };
  if (signal?.aborted) return { status: 'unavailable' };
  let cleanup = () => {};
  try {
    if (!(await waitForLookupSlot(signal))) return { status: 'unavailable' };
    const combined = combineSignal(signal, 8_000);
    cleanup = combined.cleanup;
    const res = await fetch(`${REVERSE}&lat=${lat}&lon=${lng}`, {
      headers: { 'Accept-Language': 'en' },
      signal: combined.signal,
    });
    if (!res.ok) return { status: 'unavailable' };
    const data = (await res.json()) as { display_name?: string; address?: Address };
    const full = sliceCodeUnits(data.display_name ?? '', 300);
    const short = sliceCodeUnits(shortAddress(data.address), 300);
    if (!full && !short) return { status: 'no-results' };
    const result = { status: 'ok' as const, full: full || short, short: short || full };
    if (result.full) cacheSet(reverseCache, cacheKey, { full: result.full, short: result.short });
    return result;
  } catch {
    return { status: 'unavailable' };
  } finally {
    cleanup();
  }
}

/**
 * Google Maps Geocoder fallback (M2): used only when the map page already
 * loaded the Maps JS API and Nominatim reported `unavailable` — a free-tier
 * Nominatim rate-limit (429/5xx/offline) must not dead-end checkout when the
 * page has a working Google geocoder. Returns the same discriminated shape
 * as `reverseGeocode`; never fabricates an address from raw coordinates.
 */
export async function reverseGeocodeGoogle(
  geocoder: { geocode: (req: { location: { lat: number; lng: number } }) => Promise<{ results: Array<{ formatted_address?: string; address_components?: Array<{ long_name?: string; types?: string[] }> }> }> },
  lat: number,
  lng: number,
  signal?: AbortSignal,
): Promise<ReverseGeocodeResult> {
  if (signal?.aborted) return { status: 'unavailable' };
  const cacheKey = `${lat.toFixed(5)},${lng.toFixed(5)}`;
  const cached = cacheGet(reverseCache, cacheKey);
  if (cached) return { status: 'ok', full: cached.full, short: cached.short };
  try {
    const response = await geocoder.geocode({ location: { lat, lng } });
    if (signal?.aborted) return { status: 'unavailable' };
    const first = response?.results?.[0] ?? (Array.isArray(response) ? response[0] : undefined);
    const full = sliceCodeUnits(first?.formatted_address ?? '', 300);
    if (!full) return { status: 'no-results' };
    const pick = (type: string): string => {
      for (const c of first?.address_components ?? []) {
        if (c?.types?.includes(type) && typeof c.long_name === 'string' && c.long_name) return c.long_name;
      }
      return '';
    };
    const parts = [pick('route'), pick('sublocality') || pick('locality'), pick('administrative_area_level_1')].filter(Boolean);
    const short = sliceCodeUnits(parts.join(', ') || full, 300);
    const result = { status: 'ok' as const, full, short };
    cacheSet(reverseCache, cacheKey, { full: result.full, short: result.short });
    return result;
  } catch {
    return { status: 'unavailable' };
  }
}

/** Search outcome: `ok` with places (possibly empty for "no such street"),
 *  `unavailable` when the lookup itself failed. Letting callers tell the two
 *  apart stops a 429/offline blip reading as "your street doesn't exist". */
export type AddressSearchResult =
  | { status: 'ok'; places: Place[] }
  | { status: 'unavailable' };

/** Raw Nominatim results; network/rate-limit failures report `unavailable`. */
export async function searchAddress(query: string, signal?: AbortSignal): Promise<AddressSearchResult> {
  const cacheKey = query.trim().toLowerCase();
  const cached = cacheGet(searchCache, cacheKey);
  if (cached) return { status: 'ok', places: cached };
  if (signal?.aborted) return { status: 'unavailable' };
  let cleanup = () => {};
  try {
    if (!(await waitForLookupSlot(signal))) return { status: 'unavailable' };
    const combined = combineSignal(signal, 8_000);
    cleanup = combined.cleanup;
    const res = await fetch(`${SEARCH}&q=${encodeURIComponent(query)}`, {
      headers: { 'Accept-Language': 'en' },
      signal: combined.signal,
    });
    if (!res.ok) return { status: 'unavailable' };
    const data: unknown = await res.json();
    const places = Array.isArray(data) ? (data as Place[]) : [];
    cacheSet(searchCache, cacheKey, places);
    return { status: 'ok', places };
  } catch {
    return { status: 'unavailable' };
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
