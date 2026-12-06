import { randomBytes } from 'node:crypto';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { cleanStr, optStr, requireStaff } from '../util/security';

export const MENU_OVERRIDES_COLLECTION = 'config';
export const MENU_OVERRIDES_DOC = 'menuOverrides';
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
 * validation. Guarded by test/site/price-parity.test.mjs against app/src/data/menu.ts.
 */
export const MENU_ITEM_CATALOG: Record<string, MenuCatalogEntry> = {
  sm1: { name: 'S1 – Hungarian Sausage', price: 99 },
  sm2: { name: 'S2 – Pork Tocino', price: 99 },
  sm3: { name: 'S3 – Shawarma Rice', price: 99 },
  sm4: { name: 'S4 – Jumbo Hotdog', price: 99 },
  sm5: { name: 'S5 – Korean Spam Musubi', price: 99 },
  sm_sisig: { name: "Luna's Pork Sisig", price: 99 },
  cp_korean_bbq: { name: 'Korean Barbeque Poppers', price: 99 },
  cp_korean_yangnyeom: { name: 'Korean Yangnyeom Poppers', price: 99 },
  cp_lemon_glaze: { name: 'Lemon Glaze Poppers', price: 99 },
  cp_teriyaki_gloss: { name: 'Teriyaki Gloss Poppers', price: 99 },
  cp_creamy_cheese: { name: 'Creamy Cheese Poppers', price: 99 },
  cp_mango_habanero: { name: 'Mango Habanero Poppers', price: 99 },
  s1: { name: 'Shawarma Wrap', variantPrices: { 'Buy 1 Take 1': 99, Solo: 60 } },
  s2: { name: 'Shawarma All Meat', price: 80 },
  s4: { name: 'Shawarma Burger', price: 95 },
  s5: { name: 'Shawarma Fries', price: 99 },
  s6: { name: 'Shawarma Nachos', price: 99 },
  s7: { name: 'Shawarma Quesadilla', price: 99 },
  s8: { name: 'Nachos & Fries Overload', variantPrices: { 'Buddy (1–2 pax)': 99, 'Barkada (3–5 pax)': 150 } },
  fd1: { name: 'D1 – Fries + Drink', price: 55 },
  fd2: { name: 'D2 – Fries + Hotdog + Drink', price: 65 },
  fd3: { name: 'D3 – Fries + Hotdog + Cheesestick + Drink', price: 75 },
  fd4: { name: 'D4 – Fries + Hotdog + Cheesestick + Fried Siomai + Drink', price: 89 },
  f4: { name: 'Buy 1 Take 1 French Fries', price: 50 },
  f3: { name: 'Large Fries', price: 75 },
  f5: { name: 'Bucket Fries', price: 99 },
  f2: { name: 'Terra Fries', price: 150 },
  c1: { name: 'Combo 1 – Burger + Fries', price: 60 },
  c2: { name: 'Combo 2 – Shawarma Wrap + Fries', price: 99 },
  sc1: { name: 'Super Combo 1 – Burger + Fries + Drink', price: 99 },
  sc2: { name: 'Super Combo 2 – Shawarma Wrap + Fries + Drink', price: 128 },
  c3: { name: 'Couple Snack Combo', price: 169 },
  c4_wrap_burger: { name: 'Combo 4 – Shawarma Wrap + Burger + Fries', price: 139 },
  s10: { name: 'Combo 6 – Shawarma Wrap + Shawarma Burger + Drink', price: 150 },
  c4: { name: 'Combo Promo - Halo Halo + Fries + Shawarma Wrap', price: 149 },
  e1: { name: 'Quesadilla', price: 75 },
  e3: { name: 'Mango Graham Ice Cream', price: 65 },
  e4: { name: 'Luna Leche Flan', price: 20 },
  e5: { name: 'Ube Halo Ice Cream', price: 65 },
  e6: { name: 'Choco Oreo Ice Cream', price: 65 },
  e7: { name: 'Vanilla Cheese Ice Cream', price: 65 },
  c_taro: { name: 'Purple Taro', price: 39 },
  c_cnc: { name: 'Cookies N Cream', price: 39 },
  c_dark: { name: 'Dark Chocolate', price: 39 },
  c_forest: { name: 'Black Forest', price: 39 },
  c_flan: { name: 'Leche Flan', price: 39 },
  c_straw: { name: 'Strawberry', price: 39 },
  c_rocky: { name: 'Rocky Road', price: 39 },
  c_kisses: { name: 'Choco Kisses', price: 39 },
  c_3for100: { name: '3 for ₱100 Coolers', price: 100 },
  ls1: { name: 'Classic Lemonade', price: 49 },
  ls5: { name: 'Blue Lemonade', price: 49 },
  ls3: { name: 'Lemon Strawberry', price: 49 },
  ls4: { name: 'Lemon Cucumber', price: 49 },
  oc1: { name: 'Cookies & Cream Overload', price: 65 },
  oc2: { name: 'Chocolate Oreo', price: 65 },
  oc3: { name: 'Strawberry Oreo', price: 65 },
  oc4: { name: 'Milo Oreo Float', price: 65 },
  mc1: { name: 'Milo Dinosaur', price: 65 },
  mc2: { name: 'Milo Float', price: 65 },
  mc3: { name: 'Milo Crunch', price: 65 },
  mc4: { name: 'Milo Oreo', price: 65 },
  cf_coke: { name: 'Coke Float', price: 49 },
  cf_chuckie: { name: 'Chuckie Float', price: 65 },
  cf_milo: { name: 'Cream Milo Float', price: 65 },
  cf_cnc: { name: 'Cookies and Cream Float', price: 65 },
  cf_latte: { name: 'Cafe Latte', price: 49 },
  cf_macchiato: { name: 'Caramel Macchiato', price: 49 },
  cf_cappuccino: { name: 'Ice Cappuccino', price: 49 },
  cf_choc_coffee: { name: 'Chocolate Coffee', price: 49 },
  b1: { name: 'Burger Patty', price: 55 },
  b2: { name: 'Ham & Cheese', price: 55 },
  b3: { name: 'Cheese Burger', price: 65 },
  b4: { name: 'Burger with Egg', price: 85 },
  b5: { name: 'Cheese & Egg Burger', price: 95 },
};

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

export const MENU_CONFIG_CACHE_TTL_MS = 30_000;
const menuConfigCacheByDb = new WeakMap<object, { value: MenuConfigState; expiresAt: number }>();

/** Invalidates the in-memory menu config cache for the given Firestore instance. */
export function invalidateMenuConfigCache(db: object = getFirestore()): void {
  menuConfigCacheByDb.delete(db);
}

/** Loads live menu overrides and custom items from Firestore (`config/menuOverrides`) with a short bounded TTL cache. */
export async function loadMenuConfig(db = getFirestore(), nowMs = Date.now()): Promise<MenuConfigState> {
  const cached = menuConfigCacheByDb.get(db);
  if (cached && nowMs < cached.expiresAt) {
    return cached.value;
  }
  const snap = await db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_OVERRIDES_DOC).get();
  const value: MenuConfigState = !snap.exists
    ? { items: {}, customItems: {} }
    : {
        items: normalizeMenuOverrides(snap.data()?.items),
        customItems: normalizeCustomMenuItems(snap.data()?.customItems),
      };
  menuConfigCacheByDb.set(db, { value, expiresAt: nowMs + MENU_CONFIG_CACHE_TTL_MS });
  return value;
}

/** Loads current live menu overrides directly from Firestore (`config/menuOverrides`). */
export async function loadMenuOverrides(db = getFirestore()): Promise<MenuOverridesMap> {
  return (await loadMenuConfig(db)).items;
}

/** Staff/admin callable to toggle out-of-stock or update live item/variant prices. */
export const updateMenuOverride = onCall(async (request) => {
  const updatedBy = requireStaff(request);
  const db = getFirestore();
  const ref = db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_OVERRIDES_DOC);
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

    if (rawItemId && Object.prototype.hasOwnProperty.call(currentCustom, rawItemId)) {
      const existing = currentCustom[rawItemId];
      let touched = false;
      let outOfStock = existing.outOfStock ?? false;
      let price = existing.price;
      if (Object.prototype.hasOwnProperty.call(d!, 'outOfStock')) {
        if (typeof d!.outOfStock !== 'boolean') {
          throw new HttpsError('invalid-argument', 'outOfStock must be a boolean');
        }
        outOfStock = d!.outOfStock;
        touched = true;
      }
      if (Object.prototype.hasOwnProperty.call(d!, 'price')) {
        const parsed = Number(d!.price);
        if (!isValidPrice(parsed)) {
          throw new HttpsError('invalid-argument', `Price must be a whole peso amount between 1 and ${MAX_MENU_PRICE}`);
        }
        price = parsed;
        touched = true;
      }
      if (!touched) {
        throw new HttpsError('invalid-argument', 'No override changes provided');
      }
      const nextCustom: CustomMenuItemsMap = {
        ...currentCustom,
        [rawItemId]: {
          ...existing,
          price,
          updatedAt,
          ...(outOfStock ? { outOfStock: true } : { outOfStock: undefined }),
        },
      };
      if (!outOfStock) delete nextCustom[rawItemId].outOfStock;
      tx.set(ref, {
        items: currentItems,
        customItems: nextCustom,
        updatedAt,
        updatedBy,
      });
      return { itemId: rawItemId, items: currentItems, customItems: nextCustom };
    }

    const { itemId, nextItems } = applyMenuOverrideMutation(currentItems, request.data);
    tx.set(ref, {
      items: nextItems,
      customItems: currentCustom,
      updatedAt,
      updatedBy,
    });
    return { itemId, items: nextItems, customItems: currentCustom };
  });

  invalidateMenuConfigCache(db);
  logger.info(`Menu override updated for ${result.itemId} by ${updatedBy}`);
  return {
    success: true,
    itemId: result.itemId,
    items: result.items,
    customItems: result.customItems,
    updatedAt,
    updatedBy,
  };
});

/** Staff/admin callable to create or edit a live custom menu item. */
export const saveCustomMenuItem = onCall(async (request) => {
  const updatedBy = requireStaff(request);
  const db = getFirestore();
  const ref = db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_OVERRIDES_DOC);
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
      updatedBy,
    });
    return { item, items: currentItems, customItems: nextCustomItems };
  });

  invalidateMenuConfigCache(db);
  logger.info(`Custom menu item saved (${result.item.id}: ${result.item.name}) by ${updatedBy}`);
  return {
    success: true,
    item: result.item,
    items: result.items,
    customItems: result.customItems,
    updatedAt,
    updatedBy,
  };
});

/** Staff/admin callable to delete a live custom menu item. */
export const deleteCustomMenuItem = onCall(async (request) => {
  const updatedBy = requireStaff(request);
  const db = getFirestore();
  const ref = db.collection(MENU_OVERRIDES_COLLECTION).doc(MENU_OVERRIDES_DOC);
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
      updatedBy,
    });
    return { itemId, items: currentItems, customItems: nextCustomItems };
  });

  invalidateMenuConfigCache(db);
  logger.info(`Custom menu item deleted (${result.itemId}) by ${updatedBy}`);
  return {
    success: true,
    itemId: result.itemId,
    items: result.items,
    customItems: result.customItems,
    updatedAt,
    updatedBy,
  };
});
