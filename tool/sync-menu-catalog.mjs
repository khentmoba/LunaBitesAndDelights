#!/usr/bin/env node
// Generates functions/src/menu/generated_catalog.ts from app/src/data/menu.ts
// so server-side override validation and order pricing share one source of truth.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { menuSections } from '../app/src/data/menu.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outPath = join(root, 'functions', 'src', 'menu', 'generated_catalog.ts');

const items = menuSections.flatMap((s) => s.items).filter((i) => !i.isHeader);

// Server pricing is keyed by item *name* (GENERATED_MENU_PRICES /
// GENERATED_VARIANT_PRICES): two items sharing a name would silently merge
// their price lists, letting the server accept either price for both.
// Fail the sync loudly instead of generating a wrong catalog (audit
// 2026-12-13). Repair is a rename in app/src/data/menu.ts, then re-run.
{
  const seen = new Map();
  for (const item of items) {
    const prior = seen.get(item.name);
    if (prior) {
      console.error(
        `sync:menu FAILED — duplicate menu item name "${item.name}" (${prior} and ${item.id}). ` +
        'Server pricing is name-keyed, so duplicates would merge prices. Rename one item in app/src/data/menu.ts.',
      );
      process.exit(1);
    }
    seen.set(item.name, item.id);
  }
}

function multiSelectPrices(item) {
  const totals = new Set();
  const walk = (start, picked, total) => {
    if (picked > 0) totals.add(total);
    if (picked === (item.maxSelect ?? 1)) return;
    for (let i = start; i < item.variants.length; i++) {
      walk(i + 1, picked + 1, total + item.variants[i].price);
    }
  };
  walk(0, 0, item.price ?? 0);
  return [...totals].sort((a, b) => a - b);
}

function linePrices(item) {
  if (item.allowMultiSelect && item.variants?.length) return multiSelectPrices(item);
  if (item.variants?.length) return [...new Set(item.variants.map((v) => v.price))];
  return [item.price];
}

const catalog = {};
const menuPrices = {};
const variantPrices = {};
const sectionTitles = [...new Set(
  menuSections.flatMap((s) => s.items).filter((i) => i.isHeader).map((i) => i.name),
)];

for (const item of items) {
  if (item.variants?.length && !item.allowMultiSelect) {
    const vp = Object.fromEntries(item.variants.map((v) => [v.label, v.price]));
    catalog[item.id] = { name: item.name, variantPrices: vp };
    // Emit for every non-multi variant item, not only multi-price ones: an
    // equal-price variant item with no map would skip label validation in
    // validateAndPriceItems (price checked against the flat list only).
    variantPrices[item.name] = vp;
  } else if (item.allowMultiSelect && item.variants?.length) {
    // Multi-select items need their variant labels and prices server-side:
    // the generated line-price subset sums alone cannot tell a valid
    // 3-flavour label from an 8-flavour one at the same total.
    catalog[item.id] = {
      name: item.name,
      price: item.price,
      multiSelect: {
        maxSelect: item.maxSelect ?? 1,
        variantPrices: Object.fromEntries(item.variants.map((v) => [v.label, v.price])),
      },
    };
  } else {
    catalog[item.id] = { name: item.name, price: item.price };
  }

  const prices = linePrices(item);
  const existing = menuPrices[item.name] ?? [];
  for (const p of prices) {
    if (!existing.includes(p)) existing.push(p);
  }
  menuPrices[item.name] = existing;
}

const content = `// AUTO-GENERATED from app/src/data/menu.ts by tool/sync-menu-catalog.mjs.
// Do not edit by hand — run \`npm run sync:menu\` after changing app/src/data/menu.ts.

export interface GeneratedMenuCatalogEntry {
  name: string;
  price?: number;
  variantPrices?: Record<string, number>;
  multiSelect?: {
    maxSelect: number;
    variantPrices: Record<string, number>;
  };
}

export const GENERATED_MENU_CATALOG: Record<string, GeneratedMenuCatalogEntry> = ${JSON.stringify(catalog, null, 2)};

export const GENERATED_MENU_PRICES: Record<string, number[]> = ${JSON.stringify(menuPrices, null, 2)};

export const GENERATED_VARIANT_PRICES: Record<string, Record<string, number>> = ${JSON.stringify(variantPrices, null, 2)};

/** Section-header labels; a custom item may not reuse one or it collides in the kiosk list. */
export const GENERATED_SECTION_TITLES: string[] = ${JSON.stringify(sectionTitles, null, 2)};
`;

writeFileSync(outPath, content, 'utf8');
console.log(`Synced ${items.length} menu items -> functions/src/menu/generated_catalog.ts`);
