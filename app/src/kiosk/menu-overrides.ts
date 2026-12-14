import type { MenuItem } from '../data/menu.ts';
import type { CartItem } from './cart.ts';
import {
  IMAGE_DATA_URL_RE,
  MAX_IMAGE_DATA_URL_CHARS,
  normalizeMenuConfigData,
  type CustomMenuItem,
  type CustomMenuItemsMap,
  type MenuConfigData,
  type MenuItemOverride,
  type MenuOverridesMap,
} from './menu-config-contract.ts';

export type { CustomMenuItem, CustomMenuItemsMap, MenuConfigData, MenuItemOverride, MenuOverridesMap };

const PROD_PROJECT = 'lunaexpress';
const EMU_PROJECT = 'demo-lunaexpress';
const DOC_PATH = 'databases/(default)/documents/config/menuOverrides';
const PUBLIC_DOC_PATH = 'databases/(default)/documents/config/menuPublic';

export function menuOverridesEndpoint(emulators = import.meta.env?.PUBLIC_FIREBASE_EMULATORS === '1'): string {
  return emulators
    ? `http://127.0.0.1:${Number(import.meta.env?.LUNA_EMULATOR_FIRESTORE_PORT ?? 8080)}/v1/projects/${EMU_PROJECT}/${DOC_PATH}`
    : `https://firestore.googleapis.com/v1/projects/${PROD_PROJECT}/${DOC_PATH}`;
}

/**
 * Slim storefront projection (`config/menuPublic`): same items, custom items
 * without base64 photos. Storefront pages read this instead of the full doc;
 * they keep the full endpoint as a fallback for the rollout window before
 * the first post-deploy menu mutation writes the slim doc.
 */
export function menuPublicEndpoint(emulators = import.meta.env?.PUBLIC_FIREBASE_EMULATORS === '1'): string {
  return emulators
    ? `http://127.0.0.1:${Number(import.meta.env?.LUNA_EMULATOR_FIRESTORE_PORT ?? 8080)}/v1/projects/${EMU_PROJECT}/${PUBLIC_DOC_PATH}`
    : `https://firestore.googleapis.com/v1/projects/${PROD_PROJECT}/${PUBLIC_DOC_PATH}`;
}

/** Unwraps a Firestore REST v1 typed value into a plain JS value. */
function decodeFsValue(val: unknown): unknown {
  if (!val || typeof val !== 'object') return undefined;
  const v = val as Record<string, unknown>;
  if ('booleanValue' in v) return v.booleanValue === true;
  if ('stringValue' in v) return typeof v.stringValue === 'string' ? v.stringValue : '';
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('mapValue' in v) {
    const fields = (v.mapValue as { fields?: Record<string, unknown> } | undefined)?.fields;
    if (!fields || typeof fields !== 'object') return {};
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(fields)) {
      out[k] = decodeFsValue(child);
    }
    return out;
  }
  return undefined;
}

/** Firestore REST v1 adapter: decodes `config/menuOverrides` and validates via the shared contract. */
export function parseFirestoreMenuConfig(doc: unknown): MenuConfigData {
  if (!doc || typeof doc !== 'object') return { items: {}, customItems: {} };
  const fields = (doc as Record<string, unknown>).fields as Record<string, unknown> | undefined;
  if (!fields || typeof fields !== 'object') return { items: {}, customItems: {} };
  const items = decodeFsValue(fields.items);
  const customItems = decodeFsValue(fields.customItems);
  return normalizeMenuConfigData({
    ...(items && typeof items === 'object' ? { items: items as Record<string, unknown> } : {}),
    ...(customItems && typeof customItems === 'object' ? { customItems: customItems as Record<string, unknown> } : {}),
  });
}

/** Parses a Firestore REST v1 document response for `config/menuOverrides`. */
export function parseFirestoreOverridesDoc(doc: unknown): MenuOverridesMap {
  return parseFirestoreMenuConfig(doc).items;
}

const MENU_CONFIG_CACHE_TTL_MS = 60_000;
/** A 404 (doc not written yet — e.g. the slim `menuPublic` projection before
 * its first seed) is uncached by design so the rollout fallback stays
 * visible, but re-probing it on every page load re-downloads + re-parses the
 * full ~900 KB photo doc each time. Negative-cache the miss for this short
 * window instead; `bypassCache` callers short-circuit the slim probe while
 * the entry is fresh but still fetch the full doc fresh (see
 * {@link fetchPublicMenuConfig}). */
const MENU_CONFIG_MISSING_CACHE_TTL_MS = 60_000;
const menuConfigMissingCache = new Map<string, number>();
/** Per-endpoint slots: the slim (`menuPublic`) and full (`menuOverrides`)
 * docs are fetched side by side on the menu screens, so a single shared slot
 * made each fetch evict the other's cache entry and re-download both docs on
 * every refresh despite the TTL. */
const menuConfigCache = new Map<string, { data: MenuConfigData; expiresAt: number }>();
/** One shared in-flight fetch per endpoint: overlapping page loads must not
 * race each other or let an older response overwrite a fresher cache entry.
 * The stored promise always resolves the full outcome; each joiner maps it
 * through its own throwOnError/signal/timeout (see fetchMenuConfig). */
const menuConfigInFlight = new Map<string, Promise<MenuConfigData>>();
const menuConfigFetchSeq = new Map<string, number>();

export const MENU_CONFIG_FETCH_TIMEOUT_MS = 8_000;

/**
 * Fetches only the `imageDataUrl` fields of the given custom items from the
 * full overrides doc via a Firestore REST field mask (M4): rendering a few
 * thumbnails must not download the whole ~900 KB doc (base64 photos for
 * *every* custom item). Returns item id → photo data-URL (validated); items
 * without a valid photo are omitted. Best-effort: any failure resolves `{}`.
 */
export async function fetchCustomItemPhotos(
  fetchImpl: typeof fetch = fetch,
  ids: readonly string[],
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Record<string, string>> {
  const wanted = [...new Set(ids.filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)))];
  if (wanted.length === 0) return {};
  // Encode each field path separately: encoding the joined mask would
  // percent-encode the '&' separators into one invalid path (HTTP 400,
  // verified live against prod for >=2 ids), silently defeating the mask.
  const query = wanted.map((id) => `mask.fieldPaths=${encodeURIComponent(`customItems.${id}.imageDataUrl`)}`).join('&');
  const url = `${menuOverridesEndpoint()}?${query}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? MENU_CONFIG_FETCH_TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  try {
    const res = await fetchImpl(url, { signal: controller.signal });
    if (!res.ok) return {};
    const json: unknown = await res.json();
    const photos: Record<string, string> = {};
    const fields = (json as { fields?: Record<string, unknown> } | null)?.fields;
    const custom = fields?.customItems as { mapValue?: { fields?: Record<string, { mapValue?: { fields?: Record<string, unknown> } }> } } | undefined;
    const customFields = custom?.mapValue?.fields;
    if (customFields && typeof customFields === 'object') {
      for (const id of wanted) {
        const entry = customFields[id]?.mapValue?.fields;
        const raw = entry?.imageDataUrl as { stringValue?: unknown } | undefined;
        const url2 = typeof raw?.stringValue === 'string' ? raw.stringValue.trim() : '';
        if (url2 && IMAGE_DATA_URL_RE.test(url2) && url2.length <= MAX_IMAGE_DATA_URL_CHARS) photos[id] = url2;
      }
    }
    return photos;
  } catch {
    return {};
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onCallerAbort);
  }
}

export interface FetchMenuConfigOptions {
  /** Throw on network or non-404 HTTP errors instead of returning empty config. */
  throwOnError?: boolean;
  /** Bypass the short in-memory cache and HTTP cache. */
  bypassCache?: boolean;
  /** Caller cancellation, combined with the fetch timeout below. */
  signal?: AbortSignal;
  /** Fetch deadline in ms (default {@link MENU_CONFIG_FETCH_TIMEOUT_MS}). */
  timeoutMs?: number;
}

/** Carries a fetch failure across the shared flight so each joiner can apply
 * its own throwOnError choice; throwOnError joiners rethrow the cause. */
class MenuConfigFlightError extends Error {
  // ES2022 Error.cause; declared here so the flight can carry the original
  // failure for throwOnError joiners to rethrow.
  declare readonly cause: unknown;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Menu config fetch failed');
    this.name = 'MenuConfigFlightError';
    this.cause = cause;
  }
}

/**
 * Maps a shared single-flight promise onto one caller's options: a joiner
 * that asked to throw on error rethrows failures and keeps the 404 sentinel
 * (which the flight always carries), a plain joiner swallows failures to the
 * empty shape and drops the sentinel (so its result is exactly the empty
 * config), and the joiner's own abort signal/timeout can cut the wait
 * without cancelling the flight the leader (and other joiners) still await.
 */
function joinMenuConfigFlight(
  flight: Promise<MenuConfigData>,
  opts: FetchMenuConfigOptions,
): Promise<MenuConfigData> {
  const empty = (): MenuConfigData => ({ items: {}, customItems: {} });
  const mapData = (data: MenuConfigData): MenuConfigData => {
    if (opts.throwOnError) return data;
    if ((data as MenuConfigData & { __missingDoc?: boolean }).__missingDoc) {
      const { __missingDoc: _drop, ...rest } = data as MenuConfigData & { __missingDoc?: boolean };
      return rest;
    }
    return data;
  };
  const swallowOrThrow = (err: unknown): MenuConfigData => {
    if (!opts.throwOnError) return empty();
    throw err instanceof MenuConfigFlightError ? err.cause : err;
  };
  const mapped = flight.then(mapData, swallowOrThrow);
  if (!opts.signal && opts.timeoutMs === undefined) return mapped;
  return new Promise<MenuConfigData>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => finish(() => {
      const err = opts.signal?.reason ?? new Error('Menu config fetch aborted');
      if (opts.throwOnError) reject(err);
      else resolve(empty());
    });
    const timer = setTimeout(onAbort, opts.timeoutMs ?? MENU_CONFIG_FETCH_TIMEOUT_MS);
    // Attach before the pre-aborted branch: `settled` makes the double-settle
    // safe, and an early return would leave a later `mapped` rejection
    // unhandled (the CDP exception class the in-flight cleanup guards against).
    mapped.then(
      (data) => finish(() => resolve(data)),
      (err) => finish(() => reject(err)),
    );
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** Fetches live menu overrides + custom items via Firestore REST API. */
export async function fetchMenuConfig(
  fetchImpl: typeof fetch = fetch,
  endpoint = menuOverridesEndpoint(),
  opts: FetchMenuConfigOptions = {},
): Promise<MenuConfigData> {
  const useCache = fetchImpl === fetch && !opts.bypassCache;
  if (useCache) {
    const cached = menuConfigCache.get(endpoint);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.data;
    }
    // Negative cache hit: the doc 404'd moments ago. Short-circuit to the
    // same missing shape the fetch would resolve (with the sentinel when
    // the caller asked to throw on errors, so probe callers fall back).
    const missingUntil = menuConfigMissingCache.get(endpoint);
    if (missingUntil !== undefined && Date.now() < missingUntil) {
      if (opts.throwOnError) {
        const missing = { items: {}, customItems: {} } as MenuConfigData & { __missingDoc?: boolean };
        missing.__missingDoc = true;
        return missing;
      }
      return { items: {}, customItems: {} };
    }
    if (missingUntil !== undefined) menuConfigMissingCache.delete(endpoint);
  }
  // Single-flight: a second cache-using caller for the same endpoint shares
  // the pending fetch instead of starting a competing one whose older
  // snapshot could land in the cache after a fresher response. Joiners still
  // get their own throwOnError/signal/timeout semantics (audit): returning
  // the flight verbatim made a throw-on-error probe inherit a plain caller's
  // swallow and abort controller, so "couldn't load" read as "empty menu".
  if (useCache) {
    const pending = menuConfigInFlight.get(endpoint);
    if (pending) return joinMenuConfigFlight(pending, opts);
  }
  const startedSeq = useCache ? (menuConfigFetchSeq.get(endpoint) ?? 0) + 1 : 0;
  if (useCache) menuConfigFetchSeq.set(endpoint, startedSeq);
  const canCache = () => useCache && menuConfigFetchSeq.get(endpoint) === startedSeq;
  const promise = (async (): Promise<MenuConfigData> => {
    // Bound the fetch: checkout and storefront picks await this, so a stalled
    // connection must surface as an error/retry instead of an endless spinner.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? MENU_CONFIG_FETCH_TIMEOUT_MS);
    const onCallerAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    try {
      const res = await fetchImpl(endpoint, { cache: opts.bypassCache ? 'no-store' : 'default', signal: controller.signal });
      if (res.status === 404) {
        // Missing doc is not verified-empty: encode it as a sentinel so
        // probe callers can tell "not written yet" (rollout window) from a
        // real empty menu, and negative-cache it briefly (see
        // MENU_CONFIG_MISSING_CACHE_TTL_MS) so repeated probes do not each
        // re-download the fallback doc. Encode the status on the resolved
        // value's shape instead of throwing, so probe callers never raise.
        if (canCache()) {
          menuConfigMissingCache.set(endpoint, Date.now() + MENU_CONFIG_MISSING_CACHE_TTL_MS);
        }
        // The flight always carries the sentinel; each caller maps it via
        // joinMenuConfigFlight (throwOnError keeps it, plain drops it).
        const missing = { items: {}, customItems: {} } as MenuConfigData & { __missingDoc?: boolean };
        missing.__missingDoc = true;
        return missing;
      }
      if (!res.ok) {
        throw new Error(`Menu config fetch failed (HTTP ${res.status})`);
      }
      const json: unknown = await res.json();
      const parsed = parseFirestoreMenuConfig(json);
      if (canCache()) {
        menuConfigCache.set(endpoint, { data: parsed, expiresAt: Date.now() + MENU_CONFIG_CACHE_TTL_MS });
        menuConfigMissingCache.delete(endpoint);
      }
      return parsed;
    } catch (err) {
      // Carry the failure through the shared flight; the leader maps it via
      // joinMenuConfigFlight below (throwOnError rethrows, plain swallows).
      throw new MenuConfigFlightError(err);
    } finally {
      clearTimeout(timeout);
      opts.signal?.removeEventListener('abort', onCallerAbort);
    }
  })();
  if (useCache) {
    menuConfigInFlight.set(endpoint, promise);
    // Attach a noop catch alongside the caller's await so a shared in-flight
    // rejection that every caller handles never also surfaces as an unhandled
    // rejection (CDP "exceptionThrown" in E2E). The promise itself still
    // rejects for each awaiter.
    // One derived branch handles cleanup for both outcomes: `.finally()` on
    // the shared promise would mint a second, also-rejecting branch, and a
    // `void`-discarded one surfaces as an unhandled rejection on every failed
    // cached fetch (throwOnError callers: kiosk menu, checkout refresh).
    void promise.then(
      () => { if (menuConfigInFlight.get(endpoint) === promise) menuConfigInFlight.delete(endpoint); },
      () => { if (menuConfigInFlight.get(endpoint) === promise) menuConfigInFlight.delete(endpoint); },
    );
  }
  // The leader joins its own flight too, so its throwOnError/signal/timeout
  // still apply (the flight itself always carries the full outcome).
  return joinMenuConfigFlight(promise, opts);
}

/**
 * Price/stock-only fetch against the slim `config/menuPublic` projection
 * (no base64 photos). Cart sync and checkout refresh never render photos,
 * so they should not download up to ~900 KB of custom-item images.
 *
 * A missing slim doc (404, e.g. before the first post-deploy menu mutation
 * writes it while the full doc already holds overrides) falls back to the
 * full endpoint; `fetchMenuConfig` with `throwOnError` distinguishes it from
 * a verified-empty doc. A verified-empty slim doc is trusted without the
 * fallback so a genuinely empty menu does not double-read every load.
 */
/** True while a slim-doc 404 negative-cache entry is fresh (see
 *  MENU_CONFIG_MISSING_CACHE_TTL_MS). Exported for tests. */
export function isMenuPublicMissingCached(endpoint = menuPublicEndpoint()): boolean {
  const until = menuConfigMissingCache.get(endpoint);
  return until !== undefined && Date.now() < until;
}

export async function fetchPublicMenuConfig(
  fetchImpl: typeof fetch = fetch,
  opts: FetchMenuConfigOptions = {},
): Promise<MenuConfigData> {
  // Missing-doc 404 is the only fallback trigger; a verified-empty slim doc
  // (200 with no entries) is trusted as-is on every load mode. The probe is a
  // throwOnError fetch that resolves with a __missingDoc sentinel instead of
  // throwing, so the rollout fallback never raises in the page.
  const slimEndpoint = menuPublicEndpoint();
  // `bypassCache` callers (checkout price-mismatch recovery) still honor the
  // slim-doc missing negative cache: skipping it re-probed slim→full and
  // re-downloaded the ~900 KB photo doc on every recovery attempt while the
  // slim doc was unwritten. The full doc below stays fresh (`opts` bypass
  // applies there); only the known-404 slim probe is short-circuited, and
  // only for the real fetch (injected fetchImpls in tests stay uncached).
  if (opts.bypassCache && fetchImpl === fetch && isMenuPublicMissingCached(slimEndpoint)) {
    const full = await fetchMenuConfig(fetchImpl, menuOverridesEndpoint(), opts);
    const { __missingDoc: _drop, ...rest } = full as MenuConfigData & { __missingDoc?: boolean };
    return rest;
  }
  const probed = await fetchMenuConfig(fetchImpl, slimEndpoint, { ...opts, throwOnError: true }) as MenuConfigData & { __missingDoc?: boolean };
  if (probed.__missingDoc) {
    const full = await fetchMenuConfig(fetchImpl, menuOverridesEndpoint(), opts);
    const { __missingDoc: _drop, ...rest } = full as MenuConfigData & { __missingDoc?: boolean };
    return rest;
  }
  return probed;
}

/** Slim custom-item shape returned by staff menu mutations: no `imageDataUrl`, plus a `hasImage` flag. */
export type SlimCustomMenuItemsMap = Record<
  string,
  Omit<CustomMenuItem, 'imageDataUrl'> & { hasImage?: boolean; imageDataUrl?: string }
>;

/**
 * Merges a slim (photo-less) custom-items map from a mutation response over
 * the locally known full map: prices/stock/names come from the slim items,
 * and ids absent from the slim map (deleted items) are dropped. Photo state
 * follows the slim item:
 * - carries `imageDataUrl`: the photo is known; use it.
 * - `hasImage: true` without bytes: the server has a photo this device does
 *   not know locally. Preserve a locally known photo, otherwise retain
 *   `hasImage: true` with no `imageDataUrl` so the edit form can tell
 *   "server photo unknown here" apart from "photo-less item" (and omit the
 *   photo key on save instead of deleting the server photo).
 * - otherwise: the server item has no photo; drop any locally stale one.
 */
export function mergeSlimCustomMenuItems(
  current: CustomMenuItemsMap,
  incoming: SlimCustomMenuItemsMap,
): CustomMenuItemsMap {
  const out: CustomMenuItemsMap = {};
  for (const [itemId, slim] of Object.entries(incoming)) {
    const { hasImage, imageDataUrl, ...rest } = slim;
    if (imageDataUrl) {
      out[itemId] = { ...rest, imageDataUrl } as CustomMenuItem;
    } else if (hasImage === true) {
      const local = current[itemId]?.imageDataUrl;
      out[itemId] = (local ? { ...rest, imageDataUrl: local } : { ...rest, hasImage: true }) as CustomMenuItem;
    } else {
      out[itemId] = { ...rest } as CustomMenuItem;
    }
  }
  return out;
}

/** Converts a CustomMenuItem into a kiosk MenuItem. */
export function customItemToMenuItem(custom: CustomMenuItem): MenuItem {
  return {
    id: custom.id,
    name: custom.name,
    description: custom.description,
    emoji: '',
    price: custom.price,
    ...(custom.imageDataUrl ? { imageUrl: custom.imageDataUrl } : {}),
  };
}

/** Returns null if the item is out of stock, or a copy with live price overrides applied. */
export function effectiveMenuItem(item: MenuItem, overrides: MenuOverridesMap): MenuItem | null {
  const ov = overrides[item.id];
  if (!ov) return item;
  if (ov.outOfStock) return null;
  if (ov.variantPrices && item.variants?.length && !item.allowMultiSelect) {
    return {
      ...item,
      variants: item.variants.map((v) =>
        Object.prototype.hasOwnProperty.call(ov.variantPrices!, v.label)
          ? { ...v, price: ov.variantPrices![v.label]! }
          : v,
      ),
    };
  }
  if (typeof ov.price === 'number') {
    return { ...item, price: ov.price };
  }
  return item;
}

/** Reconciles an existing cart against live menu overrides (drops out-of-stock, updates prices). */
export function syncCartWithOverrides(
  cartItems: readonly CartItem[],
  menuItems: readonly MenuItem[],
  overrides: MenuOverridesMap,
  customItems: CustomMenuItemsMap = {},
): { updated: CartItem[]; removedNames: string[]; priceChangedCount: number; renamedCount: number } {
  const byName = new Map<string, MenuItem>();
  for (const m of menuItems) {
    if (!m.isHeader) byName.set(m.name, m);
  }
  const customByName = new Map<string, CustomMenuItem>();
  for (const c of Object.values(customItems)) {
    customByName.set(c.name, c);
  }
  const updated: CartItem[] = [];
  const removedNames: string[] = [];
  let priceChangedCount = 0;
  let renamedCount = 0;

  for (const line of cartItems) {
    // Match server `validateAndPriceItems` precedence: resolve live custom items
    // by ID or name before falling back to built-in menu entries.
    const customById = line.menuItemId && Object.prototype.hasOwnProperty.call(customItems, line.menuItemId)
      ? customItems[line.menuItemId]
      : undefined;
    const custom = customById ?? customByName.get(line.name);
    if (custom || (line.menuItemId && line.menuItemId.startsWith('custom_'))) {
      if (!custom || custom.outOfStock) {
        removedNames.push(line.name);
        continue;
      }
      const priceChanged = custom.price !== line.price;
      const nameChanged = custom.name !== line.name;
      if (priceChanged) priceChangedCount++;
      if (nameChanged) renamedCount++;
      if (priceChanged || nameChanged || line.menuItemId !== custom.id) {
        updated.push({ ...line, menuItemId: custom.id, name: custom.name, price: custom.price });
      } else {
        updated.push(line);
      }
      continue;
    }
    const base = byName.get(line.name);
    if (!base) {
      removedNames.push(line.name);
      continue;
    }
    const eff = effectiveMenuItem(base, overrides);
    if (!eff) {
      removedNames.push(line.name);
      continue;
    }
    let nextPrice = line.price;
    let unresolvedVariant = false;
    if (eff.variants?.length && eff.allowMultiSelect) {
      // Multi-select lines are priced as the sum of the chosen variant prices
      // plus the base price; re-pricing to the bare base silently drops every
      // flavour surcharge the customer already saw. Mirror the server's
      // `validateAndPriceItems` checks exactly (empty segments, duplicates,
      // over-max, unknown labels all reject as `Invalid variant`): a looser
      // client check reprices a line the server then rejects, and checkout
      // recovery wipes the whole cart — the outcome B3 exists to prevent.
      const parts = line.variant.split(',').map((s) => s.trim());
      // Mirror the server catalog default: a missing `maxSelect` means 1
      // (tool/sync-menu-catalog.mjs), not unlimited — a two-flavour Large
      // Fries line must drop here instead of tripping the server's
      // `Invalid variant` cart wipe (D7).
      const maxSelect = typeof eff.maxSelect === 'number' && eff.maxSelect > 0 ? eff.maxSelect : 1;
      let sum = typeof eff.price === 'number' ? eff.price : 0;
      let matched = 0;
      for (const label of parts) {
        const v = eff.variants.find((x) => x.label === label);
        if (v) {
          sum += v.price;
          matched += 1;
        }
      }
      const wellFormed =
        parts.length > 0 &&
        parts.every((label) => label.length > 0) &&
        parts.length <= maxSelect &&
        new Set(parts).size === parts.length &&
        matched === parts.length;
      if (wellFormed) nextPrice = sum;
      else unresolvedVariant = true;
    } else if (eff.variants?.length) {
      const v = eff.variants.find((x) => x.label === line.variant);
      if (v) nextPrice = v.price;
      else unresolvedVariant = true;
    } else if (typeof eff.price === 'number') {
      nextPrice = eff.price;
    }
    // Unresolved variant: the server will throw `Invalid variant …` and the
    // checkout recovery wipes the whole cart. Signal it here instead so the
    // cart-refresh path drops the line for review (same as a removed item).
    if (unresolvedVariant) {
      removedNames.push(line.name);
      continue;
    }
    if (nextPrice !== line.price) {
      priceChangedCount++;
      updated.push({ ...line, price: nextPrice });
    } else {
      updated.push(line);
    }
  }
  return { updated, removedNames, priceChangedCount, renamedCount };
}
