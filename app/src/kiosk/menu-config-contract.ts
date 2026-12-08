// Single owner of the `config/menuOverrides` contract on the client side:
// schema limits, section/subgroup sets, image data-URL validation, and plain-object
// normalization. Both Firestore REST parsing and staff UI limits read from here.

export const MAX_MENU_PRICE = 50_000;
export const MAX_IMAGE_DATA_URL_CHARS = 45_000;
/** Client compression target stays safely under the server's 45k validation cap. */
export const CLIENT_IMAGE_COMPRESS_TARGET_CHARS = 42_000;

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

export const IMAGE_DATA_URL_RE = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+=*$/;

const VALID_SECTION_IDS = new Set<string>(MENU_SECTION_IDS);
const VALID_DRINK_SUBGROUPS = new Set<string>(DRINK_SUBGROUP_IDS);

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
  /**
   * Slim-projection flag retained only when the server has a photo whose
   * bytes are not known locally (`hasImage: true` with no `imageDataUrl`).
   * Editing such an item must omit the photo key on save instead of
   * sending null, which the server treats as photo deletion.
   */
  hasImage?: boolean;
  outOfStock?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export type CustomMenuItemsMap = Record<string, CustomMenuItem>;

export interface MenuConfigData {
  items: MenuOverridesMap;
  customItems: CustomMenuItemsMap;
}

export function isValidMenuPrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_MENU_PRICE;
}

export function isValidImageDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_IMAGE_DATA_URL_CHARS &&
    IMAGE_DATA_URL_RE.test(value)
  );
}

/** Normalizes a plain `{ items, customItems }` object against the menu config contract. */
export function normalizeMenuConfigData(raw: {
  items?: Record<string, unknown>;
  customItems?: Record<string, unknown>;
}): MenuConfigData {
  const items: MenuOverridesMap = {};
  if (raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)) {
    for (const [itemId, entryVal] of Object.entries(raw.items)) {
      if (!entryVal || typeof entryVal !== 'object' || Array.isArray(entryVal)) continue;
      const obj = entryVal as Record<string, unknown>;
      const ov: MenuItemOverride = {};
      if (obj.outOfStock === true) ov.outOfStock = true;
      if (isValidMenuPrice(obj.price)) ov.price = obj.price;
      if (obj.variantPrices && typeof obj.variantPrices === 'object' && !Array.isArray(obj.variantPrices)) {
        const vp: Record<string, number> = {};
        for (const [label, p] of Object.entries(obj.variantPrices as Record<string, unknown>)) {
          if (isValidMenuPrice(p)) vp[label] = p;
        }
        if (Object.keys(vp).length > 0) ov.variantPrices = vp;
      }
      if (ov.outOfStock || ov.price !== undefined || ov.variantPrices !== undefined) {
        items[itemId] = ov;
      }
    }
  }

  const customItems: CustomMenuItemsMap = {};
  if (raw.customItems && typeof raw.customItems === 'object' && !Array.isArray(raw.customItems)) {
    for (const [itemId, entryVal] of Object.entries(raw.customItems)) {
      if (!entryVal || typeof entryVal !== 'object' || Array.isArray(entryVal)) continue;
      const obj = entryVal as Record<string, unknown>;
      const name = typeof obj.name === 'string' ? obj.name.trim() : '';
      const sectionId = typeof obj.sectionId === 'string' ? obj.sectionId.trim() : '';
      if (name.length < 2 || !VALID_SECTION_IDS.has(sectionId) || !isValidMenuPrice(obj.price)) continue;
      const entry: CustomMenuItem = {
        id: itemId,
        name,
        description: typeof obj.description === 'string' ? obj.description.trim() : '',
        price: obj.price,
        sectionId,
      };
      if (typeof obj.createdAt === 'string' && obj.createdAt) entry.createdAt = obj.createdAt;
      if (typeof obj.updatedAt === 'string' && obj.updatedAt) entry.updatedAt = obj.updatedAt;
      if (sectionId === 'drinks') {
        const sg = typeof obj.subGroupId === 'string' ? obj.subGroupId.trim() : '';
        entry.subGroupId = VALID_DRINK_SUBGROUPS.has(sg) ? sg : 'header_coolers';
      }
      const img = typeof obj.imageDataUrl === 'string' ? obj.imageDataUrl.trim() : '';
      if (isValidImageDataUrl(img)) {
        entry.imageDataUrl = img;
      } else if (obj.hasImage === true) {
        // Slim projection: the server has a photo whose bytes this payload
        // does not carry. Keep the flag so a later edit cannot mistake the
        // item for photo-less and delete the server photo.
        entry.hasImage = true;
      }
      if (obj.outOfStock === true) entry.outOfStock = true;
      customItems[itemId] = entry;
    }
  }

  return { items, customItems };
}
