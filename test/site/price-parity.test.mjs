import test from 'node:test';
import assert from 'node:assert/strict';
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
    const pinned = GENERATED_VARIANT_PRICES[item.name];
    if (new Set(item.variants.map((v) => v.price)).size > 1) {
      assert.ok(pinned, `"${item.name}" (${item.id}) has variants at different prices but no GENERATED_VARIANT_PRICES entry — run \`npm run sync:menu\``);
    }
    if (!pinned) continue;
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
  const { readFileSync } = await import('node:fs');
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
