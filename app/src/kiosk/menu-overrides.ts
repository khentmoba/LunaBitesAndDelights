import type { MenuItem } from '../data/menu.ts';
import type { CartItem } from './cart.ts';

export interface MenuItemOverride {
  outOfStock?: boolean;
  price?: number;
  variantPrices?: Record<string, number>;
}

export type MenuOverridesMap = Record<string, MenuItemOverride>;

export interface CustomMenuItem {
  id: string;
  name: string;
  description: string;
  price: number;
  sectionId: string;
  subGroupId?: string;
  imageDataUrl?: string;
  outOfStock?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export type CustomMenuItemsMap = Record<string, CustomMenuItem>;

export interface MenuConfigData {
  items: MenuOverridesMap;
  customItems: CustomMenuItemsMap;
}

const VALID_SECTION_IDS = new Set([
  'sulit_meals',
  'chicken_poppers',
  'shawarma',
  'fries',
  'combos',
  'extras',
  'drinks',
  'burger_hotdog_combined',
]);
const VALID_DRINK_SUBGROUPS = new Set([
  'header_coolers',
  'header_lemon',
  'header_oreo',
  'header_milo',
  'header_cream_float',
  'header_coffee_foam',
]);
const IMAGE_DATA_URL_RE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+=*$/;

const PROD_PROJECT = 'lunaexpress';
const EMU_PROJECT = 'demo-lunaexpress';
const DOC_PATH = 'databases/(default)/documents/config/menuOverrides';

export function menuOverridesEndpoint(emulators = import.meta.env?.PUBLIC_FIREBASE_EMULATORS === '1'): string {
  return emulators
    ? `http://127.0.0.1:8080/v1/projects/${EMU_PROJECT}/${DOC_PATH}`
    : `https://firestore.googleapis.com/v1/projects/${PROD_PROJECT}/${DOC_PATH}`;
}

function readFsInt(val: unknown): number | undefined {
  if (!val || typeof val !== 'object') return undefined;
  const v = val as Record<string, unknown>;
  const raw = v.integerValue ?? v.doubleValue;
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 50_000 ? n : undefined;
}

function readFsStr(val: unknown): string {
  if (!val || typeof val !== 'object') return '';
  const raw = (val as Record<string, unknown>).stringValue;
  return typeof raw === 'string' ? raw : '';
}

/** Parses a Firestore REST v1 document response for `config/menuOverrides` (`items` + `customItems`). */
export function parseFirestoreMenuConfig(doc: unknown): MenuConfigData {
  if (!doc || typeof doc !== 'object') return { items: {}, customItems: {} };
  const fields = (doc as Record<string, unknown>).fields as Record<string, unknown> | undefined;

  const items: MenuOverridesMap = {};
  const itemsVal = fields?.items as { mapValue?: { fields?: Record<string, unknown> } } | undefined;
  const itemFields = itemsVal?.mapValue?.fields;
  if (itemFields && typeof itemFields === 'object') {
    for (const [itemId, entryVal] of Object.entries(itemFields)) {
      const f = (entryVal as { mapValue?: { fields?: Record<string, unknown> } } | undefined)?.mapValue?.fields;
      if (!f || typeof f !== 'object') continue;
      const ov: MenuItemOverride = {};
      if ((f.outOfStock as { booleanValue?: unknown } | undefined)?.booleanValue === true) {
        ov.outOfStock = true;
      }
      const price = readFsInt(f.price);
      if (price !== undefined) ov.price = price;
      const vpFields = (f.variantPrices as { mapValue?: { fields?: Record<string, unknown> } } | undefined)?.mapValue?.fields;
      if (vpFields && typeof vpFields === 'object') {
        const vp: Record<string, number> = {};
        for (const [label, vVal] of Object.entries(vpFields)) {
          const p = readFsInt(vVal);
          if (p !== undefined) vp[label] = p;
        }
        if (Object.keys(vp).length > 0) ov.variantPrices = vp;
      }
      if (ov.outOfStock || ov.price !== undefined || ov.variantPrices !== undefined) {
        items[itemId] = ov;
      }
    }
  }

  const customItems: CustomMenuItemsMap = {};
  const customVal = fields?.customItems as { mapValue?: { fields?: Record<string, unknown> } } | undefined;
  const customFields = customVal?.mapValue?.fields;
  if (customFields && typeof customFields === 'object') {
    for (const [itemId, entryVal] of Object.entries(customFields)) {
      const f = (entryVal as { mapValue?: { fields?: Record<string, unknown> } } | undefined)?.mapValue?.fields;
      if (!f || typeof f !== 'object') continue;
      const name = readFsStr(f.name).trim();
      const sectionId = readFsStr(f.sectionId).trim();
      const price = readFsInt(f.price);
      if (name.length < 2 || !VALID_SECTION_IDS.has(sectionId) || price === undefined) continue;
      const entry: CustomMenuItem = {
        id: itemId,
        name,
        description: readFsStr(f.description).trim(),
        price,
        sectionId,
      };
      const createdAt = readFsStr(f.createdAt);
      if (createdAt) entry.createdAt = createdAt;
      const updatedAt = readFsStr(f.updatedAt);
      if (updatedAt) entry.updatedAt = updatedAt;
      if (sectionId === 'drinks') {
        const sg = readFsStr(f.subGroupId).trim();
        entry.subGroupId = VALID_DRINK_SUBGROUPS.has(sg) ? sg : 'header_coolers';
      }
      const img = readFsStr(f.imageDataUrl).trim();
      if (img && IMAGE_DATA_URL_RE.test(img)) {
        entry.imageDataUrl = img;
      }
      if ((f.outOfStock as { booleanValue?: unknown } | undefined)?.booleanValue === true) {
        entry.outOfStock = true;
      }
      customItems[itemId] = entry;
    }
  }

  return { items, customItems };
}

/** Parses a Firestore REST v1 document response for `config/menuOverrides`. */
export function parseFirestoreOverridesDoc(doc: unknown): MenuOverridesMap {
  return parseFirestoreMenuConfig(doc).items;
}

const MENU_CONFIG_CACHE_TTL_MS = 60_000;
let menuConfigCache: { endpoint: string; data: MenuConfigData; expiresAt: number } | null = null;

/** Clears the in-memory menu config cache (used after mutations or in tests). */
export function clearMenuConfigCache(): void {
  menuConfigCache = null;
}

export interface FetchMenuConfigOptions {
  /** Throw on network or non-404 HTTP errors instead of returning empty config. */
  throwOnError?: boolean;
  /** Bypass the short in-memory cache and HTTP cache. */
  bypassCache?: boolean;
}

/** Fetches live menu overrides + custom items via Firestore REST API. */
export async function fetchMenuConfig(
  fetchImpl: typeof fetch = fetch,
  endpoint = menuOverridesEndpoint(),
  opts: FetchMenuConfigOptions = {},
): Promise<MenuConfigData> {
  const useCache = fetchImpl === fetch && !opts.bypassCache;
  if (useCache && menuConfigCache && menuConfigCache.endpoint === endpoint && Date.now() < menuConfigCache.expiresAt) {
    return menuConfigCache.data;
  }
  try {
    const res = await fetchImpl(endpoint, { cache: opts.bypassCache ? 'no-store' : 'default' });
    if (res.status === 404) {
      const empty: MenuConfigData = { items: {}, customItems: {} };
      if (useCache) menuConfigCache = { endpoint, data: empty, expiresAt: Date.now() + MENU_CONFIG_CACHE_TTL_MS };
      return empty;
    }
    if (!res.ok) {
      if (opts.throwOnError) {
        throw new Error(`Menu config fetch failed (HTTP ${res.status})`);
      }
      return { items: {}, customItems: {} };
    }
    const json: unknown = await res.json();
    const parsed = parseFirestoreMenuConfig(json);
    if (useCache) {
      menuConfigCache = { endpoint, data: parsed, expiresAt: Date.now() + MENU_CONFIG_CACHE_TTL_MS };
    }
    return parsed;
  } catch (err) {
    if (opts.throwOnError) throw err;
    return { items: {}, customItems: {} };
  }
}

/** Fetches live menu overrides via Firestore REST API; falls back to `{}` on 404/offline. */
export async function fetchMenuOverrides(
  fetchImpl: typeof fetch = fetch,
  endpoint = menuOverridesEndpoint(),
): Promise<MenuOverridesMap> {
  return (await fetchMenuConfig(fetchImpl, endpoint)).items;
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
    if (eff.variants?.length && !eff.allowMultiSelect) {
      const v = eff.variants.find((x) => x.label === line.variant);
      if (v) nextPrice = v.price;
    } else if (typeof eff.price === 'number') {
      nextPrice = eff.price;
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
