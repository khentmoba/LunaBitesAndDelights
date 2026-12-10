// Storefront picks (`?pick=s1#Solo&pick=f4&pick=@drinks`) into cart lines and
// items that still need a choice.
import { menuSections, type MenuItem } from '../data/menu.ts';
import type { CartItem } from './cart';
import {
  customItemToMenuItem,
  effectiveMenuItem,
  type CustomMenuItemsMap,
  type MenuOverridesMap,
} from './menu-overrides.ts';

export interface Preselection {
  ready: CartItem[];
  needsChoice: MenuItem[];
  sectionId: string | null;
  sectionPick: boolean;
  skippedOutOfStock: number;
}

export function resolvePicks(
  picks: Iterable<string>,
  now = Date.now(),
  overrides: MenuOverridesMap = {},
  customItems: CustomMenuItemsMap = {},
): Preselection {
  const ready: CartItem[] = [];
  const needsChoice: MenuItem[] = [];
  let sectionId: string | null = null;
  let pickedSection: string | null = null;
  let n = 0;
  let taken = 0;
  let skippedOutOfStock = 0;

  for (const pick of picks) {
    if (taken++ >= 80) break;
    if (pick.startsWith('@')) {
      const id = pick.slice(1);
      if (menuSections.some((s) => s.id === id)) pickedSection ??= id;
      continue;
    }
    const hash = pick.indexOf('#');
    const id = hash < 0 ? pick : pick.slice(0, hash);
    const label = hash < 0 ? null : pick.slice(hash + 1);

    let item: MenuItem | undefined;
    let itemSection: string | undefined;
    for (const section of menuSections) {
      for (const candidate of section.items) {
        if (candidate.id === id && !candidate.isHeader) {
          item = candidate;
          itemSection = section.id;
        }
      }
    }
    if (item) {
      const eff = effectiveMenuItem(item, overrides);
      if (!eff) {
        skippedOutOfStock++;
        continue;
      }
      item = eff;
    } else if (Object.prototype.hasOwnProperty.call(customItems, id)) {
      const custom = customItems[id]!;
      if (custom.outOfStock) {
        skippedOutOfStock++;
        continue;
      }
      item = customItemToMenuItem(custom);
      itemSection = custom.sectionId;
    } else {
      continue;
    }
    sectionId ??= itemSection ?? null;

    const variants = item.variants ?? [];
    // Multi-select picks encode the choices as `label1,label2` (cart lines
    // carry them comma-joined, matching syncCartWithOverrides). Resolve
    // them to a ready line at the summed price instead of discarding the
    // choice; unparseable or over-limit subsets fall to needsChoice.
    let variantLabel = '';
    let variantPrice: number | null = null;
    if (item.allowMultiSelect) {
      if (label !== null) {
        const chosen = [...new Set(label.split(',').map((s) => s.trim()).filter(Boolean))];
        // Default 1 matches the server catalog (sync-menu-catalog / generated
        // catalog) and the item sheet; f3/f5 omit maxSelect, so a two-label
        // pick must fall to needsChoice, not resolve to a server-rejected line.
        const maxSelect = typeof item.maxSelect === 'number' ? item.maxSelect : 1;
        const resolved = chosen.map((l) => variants.find((v) => v.label === l));
        if (chosen.length > 0 && chosen.length <= maxSelect && !resolved.some((v) => !v)) {
          variantLabel = chosen.join(',');
          variantPrice = (item.price ?? 0) + resolved.reduce((sum, v) => sum + v!.price, 0);
        }
      }
    } else if (label !== null) {
      const variant = variants.find((v) => v.label === label);
      if (variant) {
        variantLabel = variant.label;
        variantPrice = variant.price;
      }
    }
    const hasVariantChoices = variants.length > 0;
    const resolved = variantPrice !== null;
    if (hasVariantChoices && !resolved) {
      if (!needsChoice.some((m) => m.id === item.id)) needsChoice.push(item);
      continue;
    }
    ready.push({
      id: `${now}-${n++}`,
      menuItemId: item.id,
      name: item.name,
      emoji: item.emoji,
      imageUrl: item.imageUrl ?? '',
      variant: variantLabel,
      price: variantPrice ?? item.price ?? 0,
      quantity: 1,
    });
  }
  return { ready, needsChoice, sectionId: pickedSection ?? sectionId, sectionPick: pickedSection !== null, skippedOutOfStock };
}

/** MenuItem.displayPrice: the cheapest positive variant, else the item price. */
export function displayPrice(item: MenuItem): number {
  const variants = item.variants ?? [];
  if (variants.length > 0) {
    const min = Math.min(...variants.map((v) => v.price));
    if (min > 0) return min;
  }
  return item.price ?? 0;
}

/**
 * Whether the card price is a "from" price: the cheapest priced variant is
 * below the base price (or the item has no base price at all, so the shown
 * minimum is a variant price). Zero-price (free flavour) variants never make
 * the shown base price a "from" price — the displayed price is then exact.
 */
export function hasFromPrice(item: MenuItem): boolean {
  const variants = (item.variants ?? []).filter((v) => v.price > 0);
  if (!variants.length) return false;
  if (item.price === undefined || item.price === null) return true;
  return displayPrice(item) !== item.price;
}

/** The promo tape on a card: its label, or BUY 1 TAKE 1. */
export const promoOf = (item: MenuItem): string | null =>
  item.promoLabel ?? (item.isBuy1Take1 ? 'BUY 1 TAKE 1' : null);
