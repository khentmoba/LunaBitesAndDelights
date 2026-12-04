import type { MenuItem } from '../data/menu.ts';
import type { CartItem } from './cart.ts';

export interface MenuItemOverride {
  outOfStock?: boolean;
  price?: number;
  variantPrices?: Record<string, number>;
}

export type MenuOverridesMap = Record<string, MenuItemOverride>;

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

/** Parses a Firestore REST v1 document response for `config/menuOverrides`. */
export function parseFirestoreOverridesDoc(doc: unknown): MenuOverridesMap {
  if (!doc || typeof doc !== 'object') return {};
  const fields = (doc as Record<string, unknown>).fields as Record<string, unknown> | undefined;
  const itemsVal = fields?.items as { mapValue?: { fields?: Record<string, unknown> } } | undefined;
  const itemFields = itemsVal?.mapValue?.fields;
  if (!itemFields || typeof itemFields !== 'object') return {};

  const out: MenuOverridesMap = {};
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
      out[itemId] = ov;
    }
  }
  return out;
}

/** Fetches live menu overrides via Firestore REST API; falls back to `{}` on 404/offline. */
export async function fetchMenuOverrides(
  fetchImpl: typeof fetch = fetch,
  endpoint = menuOverridesEndpoint(),
): Promise<MenuOverridesMap> {
  try {
    const res = await fetchImpl(endpoint, { cache: 'no-store' });
    if (!res.ok) return {};
    const json: unknown = await res.json();
    return parseFirestoreOverridesDoc(json);
  } catch {
    return {};
  }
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
): { updated: CartItem[]; removedNames: string[]; priceChangedCount: number } {
  const byName = new Map<string, MenuItem>();
  for (const m of menuItems) {
    if (!m.isHeader) byName.set(m.name, m);
  }
  const updated: CartItem[] = [];
  const removedNames: string[] = [];
  let priceChangedCount = 0;

  for (const line of cartItems) {
    const base = byName.get(line.name);
    if (!base) {
      updated.push(line);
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
  return { updated, removedNames, priceChangedCount };
}
