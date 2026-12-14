import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { menuSections } from '../../app/src/data/menu.ts';
import {
  GENERATED_MENU_CATALOG,
  GENERATED_MENU_PRICES,
  GENERATED_SECTION_TITLES,
  GENERATED_VARIANT_PRICES,
} from '../../functions/src/menu/generated_catalog.ts';

/// functions/src/menu/generated_catalog.ts is generated from app/src/data/menu.ts
/// via `npm run sync:menu` and imported by both create_checkout.ts and overrides.ts.
/// These checks fail if menu.ts changes without re-running `npm run sync:menu`.

const menuItems = menuSections.flatMap((s) => s.items).filter((i) => !i.isHeader);

test('menu item names are unique (server pricing is name-keyed)', () => {
  // GENERATED_MENU_PRICES / GENERATED_VARIANT_PRICES key on the display
  // name, so a duplicate would silently merge two items' prices and let
  // the server accept either. tool/sync-menu-catalog.mjs fails loud on
  // the same condition; this behavior test pins the invariant in CI
  // without depending on the generator having run (audit 2026-12-13).
  const seen = new Map();
  for (const item of menuItems) {
    assert.ok(!seen.has(item.name), `duplicate menu item name "${item.name}" (${seen.get(item.name)} and ${item.id}) — server pricing is name-keyed; rename one`);
    seen.set(item.name, item.id);
  }
});

/** Every price the kiosk sheet can put on a line: base plus up to maxSelect flavour surcharges. */
function multiSelectPrices(item) {
  const totals = new Set();
  const walk = (start, picked, total) => {
    if (picked > 0) totals.add(total);
    if (picked === (item.maxSelect ?? 1)) return;
    for (let i = start; i < item.variants.length; i++) walk(i + 1, picked + 1, total + item.variants[i].price);
  };
  walk(0, 0, item.price ?? 0);
  return [...totals];
}

function linePrices(item) {
  if (item.allowMultiSelect) return multiSelectPrices(item);
  if (item.variants?.length) return item.variants.map((v) => v.price);
  return [item.price];
}

test('GENERATED_MENU_PRICES knows every menu item at every price the kiosk can charge', () => {
  for (const item of menuItems) {
    const allowed = GENERATED_MENU_PRICES[item.name];
    assert.ok(allowed, `"${item.name}" (${item.id}) is missing from GENERATED_MENU_PRICES — run \`npm run sync:menu\``);
    for (const price of linePrices(item)) {
      assert.ok(
        allowed.includes(price),
        `"${item.name}" (${item.id}) can cost ₱${price}, but GENERATED_MENU_PRICES allows only ${allowed.join(', ')} — run \`npm run sync:menu\``,
      );
    }
  }
});

test('items whose variants cost different amounts pin each variant to its price', () => {
  for (const item of menuItems) {
    if (item.allowMultiSelect || !item.variants?.length) continue;
    // Every non-multi variant item pins its map — not only multi-price ones:
    // an equal-price variant item with no map would skip label validation in
    // validateAndPriceItems (price checked against the flat list only).
    const pinned = GENERATED_VARIANT_PRICES[item.name];
    assert.ok(pinned, `"${item.name}" (${item.id}) has variants but no GENERATED_VARIANT_PRICES entry — run \`npm run sync:menu\``);
    const fromMenu = Object.fromEntries(item.variants.map((v) => [v.label, v.price]));
    assert.deepEqual(pinned, fromMenu, `GENERATED_VARIANT_PRICES["${item.name}"] does not match menu.ts — run \`npm run sync:menu\``);
  }
});

test('the generated catalog covers the full menu', () => {
  assert.ok(Object.keys(GENERATED_MENU_PRICES).length > 50);
  assert.ok(Object.keys(GENERATED_VARIANT_PRICES).length > 0);
});

test('GENERATED_SECTION_TITLES matches the header rows in menu.ts', () => {
  const headers = menuSections
    .flatMap((s) => s.items)
    .filter((i) => i.isHeader)
    .map((i) => i.name);
  assert.deepEqual(
    GENERATED_SECTION_TITLES,
    [...new Set(headers)],
    'section titles drifted from menu.ts — run `npm run sync:menu`',
  );
});

test('GENERATED_MENU_CATALOG matches app/src/data/menu.ts', () => {
  assert.equal(Object.keys(GENERATED_MENU_CATALOG).length, menuItems.length, 'GENERATED_MENU_CATALOG item count drifted from menu.ts — run `npm run sync:menu`');
  for (const item of menuItems) {
    const entry = GENERATED_MENU_CATALOG[item.id];
    assert.ok(entry, `Missing "${item.id}" (${item.name}) in GENERATED_MENU_CATALOG — run \`npm run sync:menu\``);
    assert.equal(entry.name, item.name, `Name mismatch for ${item.id}`);
    if (item.variants?.length && !item.allowMultiSelect) {
      const expected = Object.fromEntries(item.variants.map((v) => [v.label, v.price]));
      assert.deepEqual(entry.variantPrices, expected, `Variant prices mismatch for ${item.id}`);
    } else {
      assert.equal(entry.price, item.price, `Base price mismatch for ${item.id}`);
    }
  }
});

test('menu-config-contract stays in parity with functions/src/menu/overrides.ts', async () => {
  const clientContract = await import('../../app/src/kiosk/menu-config-contract.ts');
  const serverSrc = readFileSync(new URL('../../functions/src/menu/overrides.ts', import.meta.url), 'utf8');
  const parseNum = (name) => {
    const m = serverSrc.match(new RegExp(`export const ${name} = ([\\d_]+);`));
    assert.ok(m, `Missing ${name} in functions/src/menu/overrides.ts`);
    return Number(m[1].replace(/_/g, ''));
  };
  const parseList = (name) => {
    const m = serverSrc.match(new RegExp(`export const ${name} = \\[([\\s\\S]*?)\\] as const;`));
    assert.ok(m, `Missing ${name} in functions/src/menu/overrides.ts`);
    return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  };
  assert.equal(clientContract.MAX_MENU_PRICE, parseNum('MAX_MENU_PRICE'));
  assert.equal(clientContract.MAX_IMAGE_DATA_URL_CHARS, parseNum('MAX_IMAGE_DATA_URL_CHARS'));
  assert.ok(
    clientContract.CLIENT_IMAGE_COMPRESS_TARGET_CHARS <= parseNum('MAX_IMAGE_DATA_URL_CHARS'),
    'client image compression target must not exceed server validation cap',
  );
  assert.deepEqual([...clientContract.MENU_SECTION_IDS], parseList('MENU_SECTION_IDS'));
  assert.deepEqual([...clientContract.DRINK_SUBGROUP_IDS], parseList('DRINK_SUBGROUP_IDS'));
});

function ldJsonBlocks(file) {
  const src = readFileSync(new URL(file, import.meta.url), 'utf8');
  return [...src.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
}

// Note: set-membership (below) pins the price range and rejects impossible
// prices, but a stale interior price that still equals another item's price
// passes. The name-pinned check that follows closes that gap for every
// MenuItem whose name maps to menu.ts; synthetic combos with no menu.ts
// counterpart stay on the set-membership check (audit BUG-4).
function offerPrices(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) offerPrices(child, out);
    return out;
  }
  if (node['@type'] === 'Offer' && (typeof node.price === 'string' || typeof node.price === 'number')) out.push(Number(node.price));
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') offerPrices(value, out);
  }
  return out;
}

/** MenuItem name → Offer price pairs, for the name-pinned parity check. */
function namedOfferPrices(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) namedOfferPrices(child, out);
    return out;
  }
  if (node['@type'] === 'MenuItem' && typeof node.name === 'string'
    && node.offers && typeof node.offers === 'object'
    && (typeof node.offers.price === 'string' || typeof node.offers.price === 'number')) {
    out.push([node.name, Number(node.offers.price)]);
  }
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') namedOfferPrices(value, out);
  }
  return out;
}

// JSON-LD display names → menu.ts item names. Only unambiguous spellings
// are listed: names the menu.ts carries under a different display label, or
// whose JSON-LD name is shared by several menu items at one price, are
// covered by set-membership only and must not be pinned here by accident.
const LD_NAME_ALIASES = new Map([
  ['Combo 1 · burger + fries', 'Combo 1 – Burger + Fries'],
  ['Combo 2 · shawarma wrap + fries', 'Combo 2 – Shawarma Wrap + Fries'],
  ['Super Combo 1 · burger + fries + drink', 'Super Combo 1 – Burger + Fries + Drink'],
  ['Super Combo 2 · wrap + fries + drink', 'Super Combo 2 – Shawarma Wrap + Fries + Drink'],
  ['Combo 3 · 2 burgers + regular fries + 2 drinks', 'Couple Snack Combo'],
  ['Combo 4 · wrap + burger + fries', 'Combo 4 – Shawarma Wrap + Burger + Fries'],
  ['Combo 6 · wrap + shawarma burger + drink', 'Combo 6 – Shawarma Wrap + Shawarma Burger + Drink'],
  ['Combo Promo · halo-halo + fries + wrap', 'Combo Promo - Halo Halo + Fries + Shawarma Wrap'],
  ['D1 · fries + drink', 'D1 – Fries + Drink'],
  ['D2 · fries + hotdog + drink', 'D2 – Fries + Hotdog + Drink'],
  ['D3 · fries + hotdog + cheesestick + drink', 'D3 – Fries + Hotdog + Cheesestick + Drink'],
  ['D4 · fries + hotdog + cheesestick + fried siomai + drink', 'D4 – Fries + Hotdog + Cheesestick + Fried Siomai + Drink'],
  ['Terra Fries · 3 flavors', 'Terra Fries'],
  ['Coolers, any three', '3 for ₱100 Coolers'],
  ['Coolers, solo · 8 flavors', 'Purple Taro'],
]);

/** Chargeable prices for one menu item name (menu.ts prices the name resolves to). */
function pricesForName(name) {
  return menuItems.filter((i) => i.name === name).flatMap((i) => linePrices(i));
}

test('storefront JSON-LD prices stay in parity with menu.ts', () => {
  const allPrices = new Set(menuItems.flatMap((item) => linePrices(item)));
  const minPrice = Math.min(...allPrices);
  const maxPrice = Math.max(...allPrices);

  const homeBlocks = ldJsonBlocks('../../app/src/pages/index.astro');
  assert.ok(homeBlocks.length > 0, 'index.astro has no JSON-LD block to check');
  const priceRange = homeBlocks.flatMap((b) => (typeof b.priceRange === 'string' ? [b.priceRange] : []));
  assert.ok(priceRange.length > 0, 'index.astro JSON-LD has no priceRange to check');
  for (const range of priceRange) {
    const bounds = range.replace(/[₱\s]/g, '').split('–').map(Number);
    assert.equal(bounds.length, 2, `priceRange "${range}" is not a min–max pair`);
    assert.equal(bounds[0], minPrice, `priceRange min ${bounds[0]} != cheapest menu price ${minPrice}`);
    assert.equal(bounds[1], maxPrice, `priceRange max ${bounds[1]} != priciest menu price ${maxPrice}`);
  }

  const menuBlocks = ldJsonBlocks('../../app/src/pages/menu/index.astro');
  assert.ok(menuBlocks.length > 0, 'menu/index.astro has no JSON-LD block to check');
  const prices = menuBlocks.flatMap((b) => offerPrices(b));
  assert.ok(prices.length > 0, 'menu/index.astro JSON-LD has no Offer prices to check');
  for (const price of prices) {
    assert.ok(allPrices.has(price), `JSON-LD Offer price ₱${price} is not a price menu.ts can charge`);
  }

  // Name-pinned parity (audit BUG-4): set-membership alone cannot catch an
  // item↔price swap. Every MenuItem whose JSON-LD name is unambiguous must
  // carry exactly a price its menu.ts namesake can charge.
  const named = menuBlocks.flatMap((b) => namedOfferPrices(b));
  assert.ok(named.length > 20, 'menu/index.astro JSON-LD has too few named MenuItems to pin');
  // MenuItems with no unambiguous menu.ts namesake stay on set-membership
  // only. The set is closed (R2 D2): a menu.ts rename that unpins a
  // previously pinned name must fail loud here instead of silently joining
  // the skip set — widen the set deliberately, never by drift.
  const SKIP_UNPINNED = new Set([
    'Wrap, buy 1 take 1',
    'Fries, buy 1 take 1',
    'Fries & Nachos Overload · Buddy, 1–2 pax',
    'Fries & Nachos Overload · Barkada, 3–5 pax',
    'Sulit meals',
    'Chicken poppers',
  ]);
  const consumedAliases = new Set();
  const skipped = new Set();
  for (const [ldName, price] of named) {
    if (LD_NAME_ALIASES.has(ldName)) consumedAliases.add(ldName);
    const menuName = LD_NAME_ALIASES.get(ldName) ?? ldName;
    const allowed = pricesForName(menuName);
    if (allowed.length === 0) { skipped.add(ldName); continue; }
    assert.ok(
      allowed.includes(price),
      `JSON-LD "${ldName}" Offer price ₱${price} does not match menu.ts "${menuName}" (${allowed.join(', ')}) — item↔price swap?`,
    );
  }
  assert.deepEqual(
    [...consumedAliases].sort(),
    [...LD_NAME_ALIASES.keys()].sort(),
    'every LD_NAME_ALIASES key must be consumed by a JSON-LD MenuItem — a stale alias means the JSON-LD name drifted',
  );
  assert.deepEqual(
    [...skipped].sort(),
    [...SKIP_UNPINNED].sort(),
    'the unpinned MenuItem set drifted — pin the new name or widen SKIP_UNPINNED deliberately (R2 D2)',
  );
});
