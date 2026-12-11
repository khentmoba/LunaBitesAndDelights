import { randomBytes } from 'node:crypto';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { cleanStr, optStr, requireStaffAsync, enforceFixedWindowRateLimit } from '../util/security';
import { GENERATED_MENU_CATALOG, GENERATED_SECTION_TITLES } from './generated_catalog';

export const MENU_OVERRIDES_COLLECTION = 'config';
export const MENU_OVERRIDES_DOC = 'menuOverrides';
/**
 * Slim public projection of `menuOverrides` for the storefronts: same
 * `items`, and `customItems` without `imageDataUrl` (each custom item keeps
 * a `hasImage` flag instead). Storefront pages only need name/price/section/
 * stock/createdAt, so they no longer download up to ~900 KB of base64 photos
 * on every load. Written in the same transactions as the full doc; the
 * storefronts and server pricing (`loadMenuConfig`) read this projection,
 * while the kiosk/staff keep reading the full doc (thumbnails need photos).
 */
export const MENU_PUBLIC_DOC = 'menuPublic';
/** Bounds staff menu-mutation churn from a buggy/compromised client retry loop. */
export const MENU_MUTATION_RATE_MAX = 60;
export const MENU_MUTATION_RATE_WINDOW_MS = 5 * 60_000;

export const MAX_MENU_PRICE = 50_000;
export const MAX_CUSTOM_ITEMS = 20;
export const MAX_IMAGE_DATA_URL_CHARS = 45_000;
export const MAX_CUSTOM_ITEMS_BYTES = 900_000;

export const MENU_SECTION_IDS = [
  'sulit_meals',
  'chicken_poppers',
  'shawarma',
  'fries',
  'combos',
  'extras',
  'drinks',
  'burger_hotdog_combined',
] as const;
export type MenuSectionId = (typeof MENU_SECTION_IDS)[number];

export const DRINK_SUBGROUP_IDS = [
  'header_coolers',
  'header_lemon',
  'header_oreo',
  'header_milo',
  'header_cream_float',
  'header_coffee_foam',
] as const;
export type DrinkSubGroupId = (typeof DRINK_SUBGROUP_IDS)[number];

const MENU_SECTION_SET = new Set<string>(MENU_SECTION_IDS);
const DRINK_SUBGROUP_SET = new Set<string>(DRINK_SUBGROUP_IDS);
const CUSTOM_ITEM_ID_RE = /^custom_[a-z0-9_]{4,40}$/;
const IMAGE_DATA_URL_RE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+=*$/;

export interface MenuCatalogEntry {
  name: string;
  price?: number;
  variantPrices?: Record<string, number>;
  multiSelect?: {
    maxSelect: number;
    variantPrices: Record<string, number>;
  };
}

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
  sectionId: MenuSectionId;
  subGroupId?: DrinkSubGroupId;
  imageDataUrl?: string;
  outOfStock?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type CustomMenuItemsMap = Record<string, CustomMenuItem>;

export interface MenuConfigState {
  items: MenuOverridesMap;
  customItems: CustomMenuItemsMap;
}

/**
 * Canonical item-id -> name & default price catalog for server-side override
 * validation. Generated from app/src/data/menu.ts via `npm run sync:menu` and
 * guarded by test/site/price-parity.test.mjs.
 */
export const MENU_ITEM_CATALOG: Record<string, MenuCatalogEntry> = GENERATED_MENU_CATALOG;

function isValidPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_MENU_PRICE;
}

function isValidImageDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_IMAGE_DATA_URL_CHARS &&
    IMAGE_DATA_URL_RE.test(value)
  );
}

/** Sanitizes a raw Firestore `customItems` map into validated custom menu items. */
export function normalizeCustomMenuItems(raw: unknown): CustomMenuItemsMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: CustomMenuItemsMap = {};
  for (const [itemId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!CUSTOM_ITEM_ID_RE.test(itemId)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const obj = value as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const sectionId = typeof obj.sectionId === 'string' ? obj.sectionId : '';
    if (name.length < 2 || name.length > 80) continue;
    if (!MENU_SECTION_SET.has(sectionId)) continue;
    if (!isValidPrice(obj.price)) continue;

    const description = typeof obj.description === 'string' ? obj.description.trim().slice(0, 160) : '';
    const clean: CustomMenuItem = {
      id: itemId,
      name,
      description,
      price: obj.price,
      sectionId: sectionId as MenuSectionId,
      createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : '',
      updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
    };
    if (sectionId === 'drinks') {
      const sg = typeof obj.subGroupId === 'string' && DRINK_SUBGROUP_SET.has(obj.subGroupId)
        ? (obj.subGroupId as DrinkSubGroupId)
        : 'header_coolers';
      clean.subGroupId = sg;
    }
    if (isValidImageDataUrl(obj.imageDataUrl)) {
      clean.imageDataUrl = obj.imageDataUrl;
    }
    if (obj.outOfStock === true) {
      clean.outOfStock = true;
    }
    out[itemId] = clean;
  }
  return out;
}

export interface PublicCustomMenuItem extends Omit<CustomMenuItem, 'imageDataUrl'> {
  hasImage?: boolean;
}

export type PublicCustomMenuItemsMap = Record<string, PublicCustomMenuItem>;

/** Projects custom items to the slim storefront shape: no base64 photos, just a `hasImage` flag. */
export function buildMenuPublicCustomItems(customItems: CustomMenuItemsMap): PublicCustomMenuItemsMap {
  const out: PublicCustomMenuItemsMap = {};
  for (const [itemId, item] of Object.entries(customItems)) {
    const { imageDataUrl, ...rest } = item;
    out[itemId] = imageDataUrl ? { ...rest, hasImage: true } : rest;
  }
  return out;
}

/** The slim `config/menuPublic` document body derived from a full menu-config state. */
export function buildMenuPublicState(
  items: MenuOverridesMap,
  customItems: CustomMenuItemsMap,
): { items: MenuOverridesMap; customItems: PublicCustomMenuItemsMap } {
  return { items, customItems: buildMenuPublicCustomItems(customItems) };
}

/** Indexes custom menu items by canonical item name for order pricing and validation. */
export function buildCustomItemsByName(customItems: CustomMenuItemsMap): Record<string, CustomMenuItem> {
  const byName: Record<string, CustomMenuItem> = {};
  for (const item of Object.values(customItems)) {
    byName[item.name] = item;
  }
  return byName;
}

/** Sanitizes a raw Firestore `items` map into a clean, catalog-bounded override map. */
export function normalizeMenuOverrides(raw: unknown): MenuOverridesMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: MenuOverridesMap = {};
  for (const [itemId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Object.prototype.hasOwnProperty.call(MENU_ITEM_CATALOG, itemId)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = MENU_ITEM_CATALOG[itemId];
    const obj = value as Record<string, unknown>;
    const clean: MenuItemOverride = {};

    if (obj.outOfStock === true) clean.outOfStock = true;
    if (!entry.variantPrices && isValidPrice(obj.price) && obj.price !== entry.price) {
      clean.price = obj.price;
    }
    if (entry.variantPrices && obj.variantPrices && typeof obj.variantPrices === 'object' && !Array.isArray(obj.variantPrices)) {
      const vp: Record<string, number> = {};
      for (const [label, price] of Object.entries(obj.variantPrices as Record<string, unknown>)) {
        if (!Object.prototype.hasOwnProperty.call(entry.variantPrices, label)) continue;
        if (isValidPrice(price) && price !== entry.variantPrices[label]) {
          vp[label] = price;
        }
      }
      if (Object.keys(vp).length > 0) clean.variantPrices = vp;
    }

    if (clean.outOfStock || clean.price !== undefined || clean.variantPrices !== undefined) {
      out[itemId] = clean;
    }
  }
  return out;
}

/** Projects item-id overrides into a map keyed by canonical item name for order pricing. */
export function buildOverridesByName(overrides: MenuOverridesMap): Record<string, MenuItemOverride> {
  const byName: Record<string, MenuItemOverride> = {};
  for (const [itemId, override] of Object.entries(overrides)) {
    const entry = MENU_ITEM_CATALOG[itemId];
    if (entry) byName[entry.name] = override;
  }
  return byName;
}

/** Applies a validated partial staff mutation to the current overrides map. */
export function applyMenuOverrideMutation(
  current: MenuOverridesMap,
  rawInput: unknown,
): { itemId: string; nextItems: MenuOverridesMap } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new HttpsError('invalid-argument', 'Invalid menu override payload');
  }
  const d = rawInput as Record<string, unknown>;
  const itemId = cleanStr(d.itemId, 64, 'itemId');
  if (!Object.prototype.hasOwnProperty.call(MENU_ITEM_CATALOG, itemId)) {
    throw new HttpsError('invalid-argument', `Unknown menu item: ${itemId}`);
  }
  const entry = MENU_ITEM_CATALOG[itemId];
  const prev = current[itemId] ?? {};
  const next: MenuItemOverride = {
    ...(prev.outOfStock ? { outOfStock: true } : {}),
    ...(prev.price !== undefined ? { price: prev.price } : {}),
    ...(prev.variantPrices ? { variantPrices: { ...prev.variantPrices } } : {}),
  };

  let touched = false;

  if (Object.prototype.hasOwnProperty.call(d, 'outOfStock')) {
    if (typeof d.outOfStock !== 'boolean') {
      throw new HttpsError('invalid-argument', 'outOfStock must be a boolean');
    }
    touched = true;
    if (d.outOfStock) next.outOfStock = true;
    else delete next.outOfStock;
  }

  if (Object.prototype.hasOwnProperty.call(d, 'price')) {
    if (entry.variantPrices) {
      throw new HttpsError('invalid-argument', `${entry.name} uses variant prices`);
    }
    touched = true;
    if (d.price === null) {
      delete next.price;
    } else {
      const price = Number(d.price);
      if (!isValidPrice(price)) {
        throw new HttpsError('invalid-argument', `Price must be a whole peso amount between 1 and ${MAX_MENU_PRICE}`);
      }
      if (price === entry.price) delete next.price;
      else next.price = price;
    }
  }

  if (Object.prototype.hasOwnProperty.call(d, 'variantPrices')) {
    if (!entry.variantPrices) {
      throw new HttpsError('invalid-argument', `${entry.name} does not use variant prices`);
    }
    touched = true;
    if (d.variantPrices === null) {
      delete next.variantPrices;
    } else if (typeof d.variantPrices === 'object' && !Array.isArray(d.variantPrices)) {
      const merged: Record<string, number> = { ...(next.variantPrices ?? {}) };
      for (const [label, rawPrice] of Object.entries(d.variantPrices as Record<string, unknown>)) {
        if (!Object.prototype.hasOwnProperty.call(entry.variantPrices, label)) {
          throw new HttpsError('invalid-argument', `Unknown variant "${label}" for ${entry.name}`);
        }
        if (rawPrice === null) {
          delete merged[label];
        } else {
          const price = Number(rawPrice);
          if (!isValidPrice(price)) {
            throw new HttpsError('invalid-argument', `Price for ${label} must be a whole peso amount between 1 and ${MAX_MENU_PRICE}`);
          }
          if (price === entry.variantPrices[label]) delete merged[label];
          else merged[label] = price;
        }
      }
      if (Object.keys(merged).length > 0) next.variantPrices = merged;
      else delete next.variantPrices;
    } else {
      throw new HttpsError('invalid-argument', 'variantPrices must be an object or null');
    }
  }

  if (!touched) {
    throw new HttpsError('invalid-argument', 'No override changes provided');
  }

  const nextItems: MenuOverridesMap = { ...current };
  if (next.outOfStock || next.price !== undefined || next.variantPrices !== undefined) {
    nextItems[itemId] = next;
  } else {
    delete nextItems[itemId];
  }
  return { itemId, nextItems };
}

/** Applies a validated staff mutation to create or update a custom menu item. */
export function applySaveCustomMenuItem(
  current: CustomMenuItemsMap,
  rawInput: unknown,
  nowIso: string,
): { item: CustomMenuItem; nextCustomItems: CustomMenuItemsMap } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new HttpsError('invalid-argument', 'Invalid custom menu item payload');
  }
  const d = rawInput as Record<string, unknown>;
  const rawId = typeof d.id === 'string' ? d.id.trim() : '';
  let itemId = rawId;
  let existing: CustomMenuItem | undefined;

  if (itemId) {
    if (!CUSTOM_ITEM_ID_RE.test(itemId)) {
      throw new HttpsError('invalid-argument', 'Invalid custom item ID');
    }
    existing = current[itemId];
    if (!existing) {
      throw new HttpsError('not-found', `Custom menu item not found: ${itemId}`);
    }
  } else {
    if (Object.keys(current).length >= MAX_CUSTOM_ITEMS) {
      throw new HttpsError('resource-exhausted', `Maximum of ${MAX_CUSTOM_ITEMS} custom menu items reached`);
    }
    itemId = `custom_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
  }

  const name = cleanStr(d.name, 80, 'name');
  if (name.length < 2) {
    throw new HttpsError('invalid-argument', 'Item name must be at least 2 characters');
  }
  const lowerName = name.toLowerCase();
  for (const entry of Object.values(MENU_ITEM_CATALOG)) {
    if (entry.name.toLowerCase() === lowerName) {
      throw new HttpsError('already-exists', `"${entry.name}" is already on the built-in menu`);
    }
  }
  for (const title of GENERATED_SECTION_TITLES) {
    if (title.toLowerCase() === lowerName) {
      throw new HttpsError('already-exists', `"${title}" is a menu section heading`);
    }
  }
  for (const [otherId, other] of Object.entries(current)) {
    if (otherId !== itemId && other.name.toLowerCase() === lowerName) {
      throw new HttpsError('already-exists', `Another custom item named "${other.name}" already exists`);
    }
  }

  const price = Number(d.price);
  if (!isValidPrice(price)) {
    throw new HttpsError('invalid-argument', `Price must be a whole peso amount between 1 and ${MAX_MENU_PRICE}`);
  }

  const sectionId = cleanStr(d.sectionId, 40, 'sectionId');
  if (!MENU_SECTION_SET.has(sectionId)) {
    throw new HttpsError('invalid-argument', `Unknown menu section: ${sectionId}`);
  }

  let subGroupId: DrinkSubGroupId | undefined;
  if (sectionId === 'drinks') {
    const rawSub = optStr(d.subGroupId, 40);
    if (!rawSub) {
      subGroupId = 'header_coolers';
    } else if (DRINK_SUBGROUP_SET.has(rawSub)) {
      subGroupId = rawSub as DrinkSubGroupId;
    } else {
      throw new HttpsError('invalid-argument', `Unknown refreshment group: ${rawSub}`);
    }
  }

  const description = optStr(d.description, 160);

  let imageDataUrl = existing?.imageDataUrl;
  if (Object.prototype.hasOwnProperty.call(d, 'imageDataUrl')) {
    if (d.imageDataUrl === null || d.imageDataUrl === '') {
      imageDataUrl = undefined;
    } else if (isValidImageDataUrl(d.imageDataUrl)) {
      imageDataUrl = d.imageDataUrl;
    } else {
      throw new HttpsError(
        'invalid-argument',
        'Photo must be a compressed WebP, JPEG, or PNG image under 33 KB',
      );
    }
  }

  let outOfStock = existing?.outOfStock ?? false;
  if (Object.prototype.hasOwnProperty.call(d, 'outOfStock')) {
    if (typeof d.outOfStock !== 'boolean') {
      throw new HttpsError('invalid-argument', 'outOfStock must be a boolean');
    }
    outOfStock = d.outOfStock;
  }

  const item: CustomMenuItem = {
    id: itemId,
    name,
    description,
    price,
    sectionId: sectionId as MenuSectionId,
    ...(subGroupId ? { subGroupId } : {}),
    ...(imageDataUrl ? { imageDataUrl } : {}),
    ...(outOfStock ? { outOfStock: true } : {}),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  const nextCustomItems: CustomMenuItemsMap = { ...current, [itemId]: item };
  if (Buffer.byteLength(JSON.stringify(nextCustomItems), 'utf8') > MAX_CUSTOM_ITEMS_BYTES) {
    throw new HttpsError(
      'resource-exhausted',
      'Custom menu storage limit reached. Try removing an unused custom item or using smaller photos.',
    );
  }
  return { item, nextCustomItems };
}

/** Removes a custom menu item by ID. */
export function applyDeleteCustomMenuItem(
  current: CustomMenuItemsMap,
  rawInput: unknown,
): { itemId: string; nextCustomItems: CustomMenuItemsMap } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new HttpsError('invalid-argument', 'Invalid delete payload');
  }
  const d = rawInput as Record<string, unknown>;
  const itemId = cleanStr(d.itemId, 64, 'itemId');
  if (!CUSTOM_ITEM_ID_RE.test(itemId) || !Object.prototype.hasOwnProperty.call(current, itemId)) {
    throw new HttpsError('not-found', `Custom menu item not found: ${itemId}`);
  }
  const nextCustomItems: CustomMenuItemsMap = { ...current };
  delete nextCustomItems[itemId];
  return { itemId, nextCustomItems };
}

// Short enough that a staff price/stock change stops leaking stale reads to
// other warm instances within seconds, long enough to collapse the burst of
// concurrent order-placement reads onto one Firestore fetch.
export const MENU_CONFIG_CACHE_TTL_MS = 5_000;
const menuConfigCacheByDb = new WeakMap<object, { value: MenuConfigState; expiresAt: number }>();
const menuConfigInFlightByDb = new WeakMap<object, Promise<MenuConfigState>>();
const menuConfigGenerationByDb = new WeakMap<object, number>();

/** Invalidates the in-memory menu config cache for the given Firestore instance. */
export function invalidateMenuConfigCache(db: object = getFirestore()): void {
  menuConfigCacheByDb.delete(db);
  menuConfigInFlightByDb.delete(db);
  // A fetch that started before this invalidation must not write its
  // pre-mutation snapshot back over the cleared cache when it lands.
  menuConfigGenerationByDb.set(db, (menuConfigGenerationByDb.get(db) ?? 0) + 1);
}

/**
 * Loads live menu overrides and custom items for server pricing with a
 * short bounded TTL cache. Pricing needs names, prices, variants and
 * stock only, so the slim `config/menuPublic` projection (written in the
 * same transactions as the full doc) is read first; the full
 * `config/menuOverrides` doc is the fallback only when the slim doc has
 * not been written yet (rollout window), mirroring the client
 * `fetchPublicMenuConfig`. Photo bytes never reach server pricing.
 */
export async function loadMenuConfig(db = getFirestore(), nowMs = Date.now()): Promise<MenuConfigState> {
  const cached = menuConfigCacheByDb.get(db);
  if (cached && nowMs < cached.expiresAt) {
    return cached.value;
  }
  // Single-flight: concurrent cold callers on one warm instance share one
  // fetch instead of each reading the config doc (mirrors the client cache).
  const pending = menuConfigInFlightByDb.get(db);
  if (pending) return pending;
  const generation = menuConfigGenerationByDb.get(db) ?? 0;
  const fetchPromise = (async (): Promise<MenuConfigState> => {
    const publicSnap = await db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_PUBLIC_DOC).get();
    if (publicSnap.exists) {
      const value: MenuConfigState = {
        items: normalizeMenuOverrides(publicSnap.data()?.items),
        customItems: normalizeCustomMenuItems(publicSnap.data()?.customItems),
      };
      // Only cache when no staff mutation invalidated mid-flight; the caller
      // that started before the mutation still gets its snapshot, but the
      // next caller refetches instead of reading the stale write for 5s.
      if ((menuConfigGenerationByDb.get(db) ?? 0) === generation) {
        menuConfigCacheByDb.set(db, { value, expiresAt: nowMs + MENU_CONFIG_CACHE_TTL_MS });
      }
      return value;
    }
    const snap = await db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_OVERRIDES_DOC).get();
    const value: MenuConfigState = !snap.exists
      ? { items: {}, customItems: {} }
      : {
          items: normalizeMenuOverrides(snap.data()?.items),
          customItems: normalizeCustomMenuItems(snap.data()?.customItems),
        };
    // Self-seed the slim projection (F8): until the first post-deploy staff
    // mutation writes `menuPublic`, every cold load here — and every
    // storefront `fetchPublicMenuConfig` — falls back to downloading the
    // full doc (base64 photos) for price/stock only. One create-if-absent
    // write from the state we just read ends that fallback permanently;
    // a concurrent mutation's slim write always wins because staff
    // mutations write BOTH docs (the full doc just read would then be
    // stale, but this create cannot overwrite the mutation's slim doc,
    // and the generation guard below keeps the stale value uncached).
    // Best-effort: a failed seed must never fail pricing.
    if (snap.exists) {
      const publicRef = db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_PUBLIC_DOC);
      const slim = {
        ...buildMenuPublicState(value.items, value.customItems),
        updatedAt: new Date(nowMs).toISOString(),
      };
      try {
        await publicRef.create(slim);
      } catch (err) {
        // 'already-exists' (a racing load/mutation seeded it) is the norm;
        // anything else just means we keep paying the full-doc fallback.
        const code = (err as { code?: unknown })?.code;
        if (code !== 6 && code !== 'already-exists') {
          logger.warn('menuPublic self-seed failed; full-doc fallback continues', err);
        }
      }
    }
    // Only cache when no staff mutation invalidated mid-flight; the caller
    // that started before the mutation still gets its snapshot, but the
    // next caller refetches instead of reading the stale write for 5s.
    if ((menuConfigGenerationByDb.get(db) ?? 0) === generation) {
      menuConfigCacheByDb.set(db, { value, expiresAt: nowMs + MENU_CONFIG_CACHE_TTL_MS });
    }
    return value;
  })();
  menuConfigInFlightByDb.set(db, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (menuConfigInFlightByDb.get(db) === fetchPromise) {
      menuConfigInFlightByDb.delete(db);
    }
  }
}

/** Applies a validated out-of-stock or price mutation to a live custom menu item. */
export function applyCustomMenuOverrideMutation(
  currentCustom: CustomMenuItemsMap,
  rawItemId: string,
  input: Record<string, unknown>,
  updatedAt: string,
): { itemId: string; nextCustom: CustomMenuItemsMap } {
  const existing = currentCustom[rawItemId];
  let touched = false;
  let outOfStock = existing.outOfStock ?? false;
  let price = existing.price;
  if (Object.prototype.hasOwnProperty.call(input, 'outOfStock')) {
    if (typeof input.outOfStock !== 'boolean') {
      throw new HttpsError('invalid-argument', 'outOfStock must be a boolean');
    }
    outOfStock = input.outOfStock;
    touched = true;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'price')) {
    const parsed = Number(input.price);
    if (!isValidPrice(parsed)) {
      throw new HttpsError('invalid-argument', `Price must be a whole peso amount between 1 and ${MAX_MENU_PRICE}`);
    }
    price = parsed;
    touched = true;
  }
  if (!touched) {
    throw new HttpsError('invalid-argument', 'No override changes provided');
  }
  const updated: CustomMenuItem = {
    ...existing,
    price,
    updatedAt,
    ...(outOfStock ? { outOfStock: true } : {}),
  };
  if (!outOfStock) delete updated.outOfStock;
  return {
    itemId: rawItemId,
    nextCustom: { ...currentCustom, [rawItemId]: updated },
  };
}

/** Staff/admin callable to toggle out-of-stock or update live item/variant prices. */
// 120s: the client deadline is 150s (menu-manager.ts). Each mutation
// rewrites both config docs in one transaction, so a cold instance can
// commit near the client deadline without the client reading it as failed.
export const updateMenuOverride = onCall({ timeoutSeconds: 120 }, async (request) => {
  const updatedBy = await requireStaffAsync(request);
  await enforceFixedWindowRateLimit(
    `staff:menu:${updatedBy}`,
    MENU_MUTATION_RATE_MAX,
    MENU_MUTATION_RATE_WINDOW_MS,
    'Too many menu changes. Please wait a few minutes before editing again.',
  );
  const db = getFirestore();
  const ref = db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_OVERRIDES_DOC);
  const publicRef = db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_PUBLIC_DOC);
  const updatedAt = new Date().toISOString();

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : undefined;
    const currentItems = normalizeMenuOverrides(data?.items);
    const currentCustom = normalizeCustomMenuItems(data?.customItems);
    const d = (request.data && typeof request.data === 'object' && !Array.isArray(request.data))
      ? (request.data as Record<string, unknown>)
      : null;
    const rawItemId = typeof d?.itemId === 'string' ? d.itemId.trim() : '';

    if (rawItemId && d && Object.prototype.hasOwnProperty.call(currentCustom, rawItemId)) {
      const { itemId, nextCustom } = applyCustomMenuOverrideMutation(currentCustom, rawItemId, d, updatedAt);
      tx.set(ref, {
        items: currentItems,
        customItems: nextCustom,
        updatedAt,
      });
      tx.set(publicRef, {
        ...buildMenuPublicState(currentItems, nextCustom),
        updatedAt,
      });
      return { itemId, items: currentItems, customItems: nextCustom };
    }

    const { itemId, nextItems } = applyMenuOverrideMutation(currentItems, request.data);
    tx.set(ref, {
      items: nextItems,
      customItems: currentCustom,
      updatedAt,
    });
    tx.set(publicRef, {
      ...buildMenuPublicState(nextItems, currentCustom),
      updatedAt,
    });
    return { itemId, items: nextItems, customItems: currentCustom };
  });

  invalidateMenuConfigCache(db);
  logger.info(`Menu override updated for ${result.itemId} by ${updatedBy}`);
  return {
    success: true,
    itemId: result.itemId,
    items: result.items,
    customItems: buildMenuPublicCustomItems(result.customItems),
    updatedAt,
    updatedBy,
  };
});

/** Staff/admin callable to create or edit a live custom menu item. */
export const saveCustomMenuItem = onCall({ timeoutSeconds: 120 }, async (request) => {
  const updatedBy = await requireStaffAsync(request);
  await enforceFixedWindowRateLimit(
    `staff:menu:${updatedBy}`,
    MENU_MUTATION_RATE_MAX,
    MENU_MUTATION_RATE_WINDOW_MS,
    'Too many menu changes. Please wait a few minutes before editing again.',
  );
  const db = getFirestore();
  const ref = db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_OVERRIDES_DOC);
  const publicRef = db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_PUBLIC_DOC);
  const updatedAt = new Date().toISOString();

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : undefined;
    const currentItems = normalizeMenuOverrides(data?.items);
    const currentCustom = normalizeCustomMenuItems(data?.customItems);
    const { item, nextCustomItems } = applySaveCustomMenuItem(currentCustom, request.data, updatedAt);
    tx.set(ref, {
      items: currentItems,
      customItems: nextCustomItems,
      updatedAt,
    });
    tx.set(publicRef, {
      ...buildMenuPublicState(currentItems, nextCustomItems),
      updatedAt,
    });
    return { item, items: currentItems, customItems: nextCustomItems };
  });

  invalidateMenuConfigCache(db);
  logger.info(`Custom menu item saved (${result.item.id}: ${result.item.name}) by ${updatedBy}`);
  return {
    success: true,
    item: result.item,
    items: result.items,
    customItems: buildMenuPublicCustomItems(result.customItems),
    updatedAt,
    updatedBy,
  };
});

/** Staff/admin callable to delete a live menu item. */
export const deleteCustomMenuItem = onCall({ timeoutSeconds: 120 }, async (request) => {
  const updatedBy = await requireStaffAsync(request);
  await enforceFixedWindowRateLimit(
    `staff:menu:${updatedBy}`,
    MENU_MUTATION_RATE_MAX,
    MENU_MUTATION_RATE_WINDOW_MS,
    'Too many menu changes. Please wait a few minutes before editing again.',
  );
  const db = getFirestore();
  const ref = db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_OVERRIDES_DOC);
  const publicRef = db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_PUBLIC_DOC);
  const updatedAt = new Date().toISOString();

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : undefined;
    const currentItems = normalizeMenuOverrides(data?.items);
    const currentCustom = normalizeCustomMenuItems(data?.customItems);
    const { itemId, nextCustomItems } = applyDeleteCustomMenuItem(currentCustom, request.data);
    tx.set(ref, {
      items: currentItems,
      customItems: nextCustomItems,
      updatedAt,
    });
    tx.set(publicRef, {
      ...buildMenuPublicState(currentItems, nextCustomItems),
      updatedAt,
    });
    return { itemId, items: currentItems, customItems: nextCustomItems };
  });

  invalidateMenuConfigCache(db);
  logger.info(`Custom menu item deleted (${result.itemId}) by ${updatedBy}`);
  return {
    success: true,
    itemId: result.itemId,
    items: result.items,
    customItems: buildMenuPublicCustomItems(result.customItems),
    updatedAt,
    updatedBy,
  };
});
