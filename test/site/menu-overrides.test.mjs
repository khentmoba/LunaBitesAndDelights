import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
/// Reads the built storefront JS bundle referenced by <script type="module">
/// (Astro emits /_astro/<page>.<hash>.js, ESM with side-effect imports of
/// shared chunks). jsdom cannot load module scripts, so this inlines the
/// bundle graph (relative imports only) into one classic script that tests
/// eval — the exact code production serves under the strict CSP.
function bundleScriptOf(html, rel) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const m = html.match(/<script[^>]*type="module"[^>]*src="([^"]+)"/i)
    || html.match(/<script[^>]*src="([^"]+)"[^>]*type="module"/i);
  assert.ok(m, rel + ' must reference a built JS bundle (script type="module")');
  const seen = new Set();
  const read = (spec) => {
    const file = join(root, 'build', 'app', spec.replace(/^\//, ''));
    assert.ok(existsSync(file), rel + ': bundle ' + spec + ' missing from build/app');
    if (seen.has(file)) return '';
    seen.add(file);
    let code = readFileSync(file, 'utf8');
    const dir = dirname(file);
    code = code.replace(/import\s*(?:[^'";]+?\s*from\s*)?["']([^"']+)["'];?/g, (_m, dep) => {
      if (!dep.startsWith('.')) return '';
      const depFile = join(dir, dep);
      return readFile(depFile);
    });
    code = code.replace(/^\s*export\s+/gm, '');
    return code;
  };
  const readFile = (file) => {
    if (seen.has(file)) return '';
    seen.add(file);
    assert.ok(existsSync(file), rel + ': chunk ' + file + ' missing from build/app');
    let code = readFileSync(file, 'utf8');
    const dir = dirname(file);
    code = code.replace(/import\s*(?:[^'";]+?\s*from\s*)?["']([^"']+)["'];?/g, (_m, dep) => {
      if (!dep.startsWith('.')) return '';
      return readFile(join(dir, dep));
    });
    code = code.replace(/^\s*export\s+/gm, '');
    return code;
  };
  return read(m[1]);
}

import { menuSections } from '../../app/src/data/menu.ts';
import {
  customItemToMenuItem,
  effectiveMenuItem,
  fetchCustomItemPhotos,
  fetchMenuConfig,
  fetchPublicMenuConfig,
  mergeSlimCustomMenuItems,
  parseFirestoreMenuConfig,
  parseFirestoreOverridesDoc,
  syncCartWithOverrides,
} from '../../app/src/kiosk/menu-overrides.ts';
import { resolvePicks } from '../../app/src/kiosk/preselect.ts';
import {
  assertImageFileWithinLimits,
  buildCatalogEntries,
  countOverrideStats,
  filterMenuCatalog,
  MAX_IMAGE_FILE_BYTES,
  parsePesoInput,
} from '../../app/src/staff/menu-manager.ts';

const allItems = menuSections.flatMap((s) => s.items).filter((i) => !i.isHeader);
const byId = new Map(allItems.map((i) => [i.id, i]));

test('parseFirestoreOverridesDoc parses outOfStock, single price, and variantPrices', () => {
  const parsed = parseFirestoreOverridesDoc({
    fields: {
      items: {
        mapValue: {
          fields: {
            e6: { mapValue: { fields: { outOfStock: { booleanValue: true } } } },
            e7: { mapValue: { fields: { outOfStock: { booleanValue: true } } } },
            c3: { mapValue: { fields: { price: { integerValue: '198' } } } },
            s1: {
              mapValue: {
                fields: {
                  variantPrices: {
                    mapValue: {
                      fields: { Solo: { integerValue: '70' } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  assert.deepEqual(parsed, {
    e6: { outOfStock: true },
    e7: { outOfStock: true },
    c3: { price: 198 },
    s1: { variantPrices: { Solo: 70 } },
  });
});

test('M4: fetchCustomItemPhotos masks only the requested photo fields and validates them', async () => {
  const seen = [];
  const fakeFetch = async (url) => {
    seen.push(String(url));
    return {
      ok: true,
      json: async () => ({
        fields: {
          customItems: {
            mapValue: {
              fields: {
                custom_a: { mapValue: { fields: { imageDataUrl: { stringValue: 'data:image/webp;base64,QUJD' } } } },
                custom_b: { mapValue: { fields: { imageDataUrl: { stringValue: 'not-a-data-url' } } } },
              },
            },
          },
        },
      }),
    };
  };
  const photos = await fetchCustomItemPhotos(fakeFetch, ['custom_a', 'custom_b', 'bad id!']);
  assert.deepEqual(photos, { custom_a: 'data:image/webp;base64,QUJD' }, 'only valid data-URL photos survive');
  assert.equal(seen.length, 1);
  assert.match(seen[0], /mask\.fieldPaths=customItems\.custom_a\.imageDataUrl/, 'first masked path present');
  assert.match(seen[0], /customItems\.custom_b\.imageDataUrl/, 'second masked path present');
  // The separators must survive as real params: encoding the joined mask
  // turns them into %26/%3D and Firestore rejects the whole request (400).
  assert.ok(!seen[0].includes('%26'), 'mask separators are not percent-encoded into one invalid path');
  const maskParams = [...new URL(seen[0]).searchParams.getAll('mask.fieldPaths')];
  assert.deepEqual(maskParams, ['customItems.custom_a.imageDataUrl', 'customItems.custom_b.imageDataUrl'], 'the URL parses to one mask.fieldPaths param per id');
  assert.ok(!seen[0].includes('bad'), 'malformed ids never reach the URL');
  // Empty/invalid input never fetches; a failed read resolves {} (best-effort).
  let calls = 0;
  assert.deepEqual(await fetchCustomItemPhotos(async () => { calls++; return { ok: false, json: async () => ({}) }; }, []), {});
  assert.equal(calls, 0);
  assert.deepEqual(await fetchCustomItemPhotos(async () => { throw new Error('down'); }, ['custom_a']), {});
});

test('effectiveMenuItem hides out-of-stock items and applies price overrides', () => {
  const overrides = {
    e6: { outOfStock: true },
    c3: { price: 198 },
    s1: { variantPrices: { Solo: 70 } },
  };
  assert.equal(effectiveMenuItem(byId.get('e6'), overrides), null);
  assert.equal(effectiveMenuItem(byId.get('c3'), overrides)?.price, 198);
  const wrap = effectiveMenuItem(byId.get('s1'), overrides);
  assert.equal(wrap?.variants?.find((v) => v.label === 'Solo')?.price, 70);
  assert.equal(wrap?.variants?.find((v) => v.label === 'Buy 1 Take 1')?.price, 99);
});

test('resolvePicks skips out-of-stock items and uses overridden prices', () => {
  const overrides = {
    e6: { outOfStock: true },
    c3: { price: 198 },
  };
  const res = resolvePicks(['e6', 'c3'], 1000, overrides);
  assert.equal(res.skippedOutOfStock, 1);
  assert.equal(res.ready.length, 1);
  assert.equal(res.ready[0].name, 'Couple Snack Combo');
  assert.equal(res.ready[0].price, 198);
});

test('syncCartWithOverrides drops out-of-stock lines and updates changed prices', () => {
  const cartLines = [
    { id: '1', name: 'Choco Oreo Ice Cream', emoji: '', imageUrl: '', variant: '', price: 65, quantity: 1 },
    { id: '2', name: 'Couple Snack Combo', emoji: '', imageUrl: '', variant: '', price: 169, quantity: 2 },
  ];
  const synced = syncCartWithOverrides(cartLines, allItems, {
    e6: { outOfStock: true },
    c3: { price: 198 },
  });
  assert.deepEqual(synced.removedNames, ['Choco Oreo Ice Cream']);
  assert.equal(synced.priceChangedCount, 1);
  assert.equal(synced.updated.length, 1);
  assert.equal(synced.updated[0].price, 198);
});

test('syncCartWithOverrides keeps multi-select flavour surcharges', () => {
  const multi = {
    id: 'multi_1',
    name: 'Mix and match',
    price: 100,
    allowMultiSelect: true,
    maxSelect: 2,
    variants: [
      { label: 'Purple Taro', price: 10 },
      { label: 'Cookies N Cream', price: 0 },
      { label: 'Dark Chocolate', price: 0 },
    ],
  };
  const line = {
    id: '1',
    menuItemId: 'multi_1',
    name: 'Mix and match',
    emoji: '',
    imageUrl: '',
    variant: 'Purple Taro, Cookies N Cream',
    price: 110,
    quantity: 1,
  };
  const synced = syncCartWithOverrides([line], [multi], {});
  assert.equal(synced.priceChangedCount, 0);
  assert.equal(synced.updated[0].price, 110);
});

test('syncCartWithOverrides drops multi-select lines with an empty variant instead of forcing a cart wipe', () => {
  const multi = {
    id: 'multi_1',
    name: 'Mix and match',
    price: 100,
    allowMultiSelect: true,
    maxSelect: 2,
    variants: [
      { label: 'Purple Taro', price: 10 },
      { label: 'Cookies N Cream', price: 0 },
    ],
  };
  // Hand-edited/legacy cart line: empty variant on a multi-select item. The
  // server rejects it as an invalid variant and checkout recovery wipes the
  // whole cart; sync must drop the single line with the removed message (B3).
  const line = {
    id: '1',
    menuItemId: 'multi_1',
    name: 'Mix and match',
    emoji: '',
    imageUrl: '',
    variant: '',
    price: 100,
    quantity: 1,
  };
  const synced = syncCartWithOverrides([line], [multi], {});
  assert.deepEqual(synced.removedNames, ['Mix and match']);
  assert.equal(synced.updated.length, 0);
});

test('syncCartWithOverrides drops malformed multi-select variants the server rejects (trailing comma, duplicates, over-max)', () => {
  const multi = {
    id: 'multi_1',
    name: 'Mix and match',
    price: 100,
    allowMultiSelect: true,
    maxSelect: 2,
    variants: [
      { label: 'Purple Taro', price: 10 },
      { label: 'Cookies N Cream', price: 0 },
    ],
  };
  const cartLine = (variant, price) => ({
    id: '1',
    menuItemId: 'multi_1',
    name: 'Mix and match',
    emoji: '',
    imageUrl: '',
    variant,
    price,
    quantity: 1,
  });
  // Each shape below is rejected server-side as `Invalid variant`
  // (create_checkout.ts validateAndPriceItems): empty segments, duplicates,
  // over-maxSelect. Sync must drop the line, not reprice it (D2).
  for (const [variant, price] of [
    ['Purple Taro,', 110],
    [',Purple Taro', 110],
    ['Purple Taro, ,Cookies N Cream', 110],
    ['Purple Taro, Purple Taro', 120],
    ['Purple Taro, Cookies N Cream, Purple Taro', 120],
  ]) {
    const synced = syncCartWithOverrides([cartLine(variant, price)], [multi], {});
    assert.deepEqual(synced.removedNames, ['Mix and match'], `variant "${variant}" must drop, not reprice`);
    assert.equal(synced.updated.length, 0);
  }
  // A well-formed two-flavour line still reprices to base + surcharges.
  const good = syncCartWithOverrides([cartLine('Purple Taro, Cookies N Cream', 100)], [multi], {});
  assert.equal(good.updated.length, 1);
  assert.equal(good.updated[0].price, 110);

  // Missing `maxSelect` defaults to 1 server-side (catalog default), so a
  // two-label line on an item without an explicit max must drop, not
  // reprice — otherwise checkout rejects it and wipes the cart (D7).
  const noMax = {
    id: 'multi_2',
    name: 'Large Fries',
    price: 85,
    allowMultiSelect: true,
    variants: [
      { label: 'Cheese', price: 10 },
      { label: 'Sour Cream', price: 10 },
    ],
  };
  const twoFlavour = {
    id: '2',
    menuItemId: 'multi_2',
    name: 'Large Fries',
    emoji: '',
    imageUrl: '',
    variant: 'Cheese, Sour Cream',
    price: 105,
    quantity: 1,
  };
  const droppedOverMax = syncCartWithOverrides([twoFlavour], [noMax], {});
  assert.deepEqual(droppedOverMax.removedNames, ['Large Fries']);
  assert.equal(droppedOverMax.updated.length, 0);
  const oneFlavour = { ...twoFlavour, variant: 'Cheese', price: 95 };
  const kept = syncCartWithOverrides([oneFlavour], [noMax], {});
  assert.equal(kept.updated.length, 1);
  assert.equal(kept.updated[0].price, 95);
});

test('syncCartWithOverrides drops lines whose variant no longer resolves (server would wipe the cart otherwise)', () => {
  const wrap = {
    id: 's1',
    name: 'Shawarma Wrap',
    emoji: '🌯',
    description: '',
    imageUrl: '',
    variants: [
      { label: 'Buy 1 Take 1', price: 99 },
      { label: 'Solo', price: 60 },
    ],
  };
  const line = {
    id: '1',
    menuItemId: 's1',
    name: 'Shawarma Wrap',
    emoji: '🌯',
    imageUrl: '',
    variant: 'Mega', // no live variant with this label
    price: 99,
    quantity: 1,
  };
  const synced = syncCartWithOverrides([line], [wrap], {});
  assert.deepEqual(synced.removedNames, ['Shawarma Wrap']);
  assert.equal(synced.updated.length, 0);
});

test('staff menu-manager helpers validate peso inputs, count stats, and filter items', () => {
  assert.equal(parsePesoInput('198'), 198);
  assert.equal(parsePesoInput('0'), null);
  assert.equal(parsePesoInput('-5'), null);
  assert.equal(parsePesoInput('19.5'), null);
  assert.equal(parsePesoInput('abc'), null);

  const entries = menuSections.flatMap((s) =>
    s.items.filter((i) => !i.isHeader).map((item) => ({ sectionId: s.id, sectionTitle: s.title, item })),
  );
  const overrides = {
    e6: { outOfStock: true },
    e7: { outOfStock: true },
    c3: { price: 198 },
  };
  assert.deepEqual(countOverrideStats(entries, overrides), {
    total: entries.length,
    added: 0,
    outOfStock: 2,
    customPrice: 1,
  });
  assert.equal(filterMenuCatalog(entries, overrides, 'oos', 'all', '').length, 2);
  assert.equal(filterMenuCatalog(entries, overrides, 'custom', 'all', '').length, 1);
  assert.equal(filterMenuCatalog(entries, overrides, 'all', 'all', 'couple snack')[0]?.item.id, 'c3');
});

test('built storefront and full menu pages hide out-of-stock rows and update prices from live overrides', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const docPayload = {
    fields: {
      items: {
        mapValue: {
          fields: {
            e6: { mapValue: { fields: { outOfStock: { booleanValue: true } } } },
            e7: { mapValue: { fields: { outOfStock: { booleanValue: true } } } },
            c3: { mapValue: { fields: { price: { integerValue: '198' } } } },
          },
        },
      },
    },
  };
  for (const rel of ['build/app/index.html', 'build/app/menu/index.html']) {
    const file = join(root, rel);
    assert.ok(existsSync(file), `${rel} must exist after build`);
    const html = readFileSync(file, 'utf8');
    const bundleMatch = html.match(/<script[^>]*type="module"[^>]*src="([^"]+)"/i)
      || html.match(/<script[^>]*src="([^"]+)"[^>]*type="module"/i);
    assert.ok(bundleMatch, `${rel} must reference a built JS bundle (script type="module")`);
    const bundleFile = join(root, 'build', 'app', bundleMatch[1].replace(/^\//, ''));
    assert.ok(existsSync(bundleFile), `${rel}: bundle ${bundleMatch[1]} missing from build/app`);
    const scripts = [[null, bundleScriptOf(html, rel)]];
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://lunabitesanddelights.test/' });
    const { window } = dom;
    window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });
    window.fetch = async () => ({ ok: true, json: async () => docPayload });
    window.eval(scripts[scripts.length - 1][1]);
    await new Promise((r) => setTimeout(r, 20));
    const { document } = window;
    assert.equal(document.querySelector('.row[data-pick="e6"]').style.display, 'none', `${rel}: e6 must be hidden`);
    assert.equal(document.querySelector('.row[data-pick="e7"]').style.display, 'none', `${rel}: e7 must be hidden`);
    assert.equal(
      document.querySelector('.row[data-pick="c3"] .row__price').textContent,
      '₱198',
      `${rel}: c3 price must update to ₱198`,
    );
    // B-1 (2026-12-14 audit): out-of-stock items must also leave the Menu
    // JSON-LD, not just the visible rows — otherwise rich results keep
    // advertising unavailable items.
    if (rel === 'build/app/menu/index.html') {
      const ld = [...document.querySelectorAll('script[type="application/ld+json"]')]
        .map((n) => n.textContent)
        .find((t) => t.includes('"@type":"Menu"'));
      assert.ok(ld, 'menu page must carry Menu JSON-LD');
      const data = JSON.parse(ld);
      const names = (data.hasMenuSection || []).flatMap((s) => (s.hasMenuItem || []).map((i) => i.name));
      assert.ok(!names.includes('Choco Oreo Ice Cream'), 'out-of-stock e6 must be dropped from Menu JSON-LD');
      assert.ok(!names.includes('Vanilla Cheese Ice Cream'), 'out-of-stock e7 must be dropped from Menu JSON-LD');
      assert.ok(names.includes('Shawarma Wrap'), 'in-stock items stay in Menu JSON-LD');
    }
  }
});

test('parseFirestoreMenuConfig, resolvePicks, syncCartWithOverrides, and catalog helpers handle custom items', () => {
  const validImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const config = parseFirestoreMenuConfig({
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: {
        mapValue: {
          fields: {
            custom_matcha1: {
              mapValue: {
                fields: {
                  name: { stringValue: 'Iced Matcha Cooler' },
                  description: { stringValue: 'Sweet matcha' },
                  price: { integerValue: '59' },
                  sectionId: { stringValue: 'drinks' },
                  subGroupId: { stringValue: 'header_coolers' },
                  imageDataUrl: { stringValue: validImg },
                },
              },
            },
          },
        },
      },
    },
  });
  assert.equal(config.customItems.custom_matcha1.name, 'Iced Matcha Cooler');
  assert.equal(config.customItems.custom_matcha1.price, 59);
  assert.equal(config.customItems.custom_matcha1.subGroupId, 'header_coolers');
  assert.equal(customItemToMenuItem(config.customItems.custom_matcha1).imageUrl, validImg);

  const picks = resolvePicks(['custom_matcha1'], 2000, {}, config.customItems);
  assert.equal(picks.ready.length, 1);
  assert.equal(picks.ready[0].name, 'Iced Matcha Cooler');
  assert.equal(picks.ready[0].price, 59);
  assert.equal(picks.sectionId, 'drinks');

  const synced = syncCartWithOverrides(
    [{ id: '1', menuItemId: 'custom_matcha1', name: 'Old Matcha Name', emoji: '', imageUrl: validImg, variant: '', price: 49, quantity: 1 }],
    allItems,
    {},
    config.customItems,
  );
  assert.equal(synced.priceChangedCount, 1);
  assert.equal(synced.renamedCount, 1);
  assert.equal(synced.removedNames.length, 0);
  assert.equal(synced.updated[0].name, 'Iced Matcha Cooler');
  assert.equal(synced.updated[0].price, 59);

  const entries = buildCatalogEntries(config.customItems);
  const stats = countOverrideStats(entries, {}, config.customItems);
  assert.equal(stats.added, 1);
  assert.equal(filterMenuCatalog(entries, {}, 'added', 'all', '', config.customItems).length, 1);
});

test('built storefront and full menu pages inject custom items into matching sections with working tally', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const validImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const docPayload = {
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: {
        mapValue: {
          fields: {
            custom_matcha1: {
              mapValue: {
                fields: {
                  name: { stringValue: 'Iced Matcha Cooler' },
                  price: { integerValue: '59' },
                  sectionId: { stringValue: 'drinks' },
                  subGroupId: { stringValue: 'header_coolers' },
                  imageDataUrl: { stringValue: validImg },
                  createdAt: { stringValue: '2026-12-04T06:00:00.000Z' },
                },
              },
            },
          },
        },
      },
    },
  };
  for (const rel of ['build/app/index.html', 'build/app/menu/index.html']) {
    const file = join(root, rel);
    assert.ok(existsSync(file), `${rel} must exist after build`);
    const html = readFileSync(file, 'utf8');
    const bundleMatch = html.match(/<script[^>]*type="module"[^>]*src="([^"]+)"/i)
      || html.match(/<script[^>]*src="([^"]+)"[^>]*type="module"/i);
    assert.ok(bundleMatch, `${rel} must reference a built JS bundle (script type="module")`);
    const bundleFile = join(root, 'build', 'app', bundleMatch[1].replace(/^\//, ''));
    assert.ok(existsSync(bundleFile), `${rel}: bundle ${bundleMatch[1]} missing from build/app`);
    const scripts = [[null, bundleScriptOf(html, rel)]];
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://lunabitesanddelights.test/' });
    const { window } = dom;
    window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });
    window.fetch = async () => ({ ok: true, json: async () => docPayload });
    window.eval(scripts[scripts.length - 1][1]);
    await new Promise((r) => setTimeout(r, 20));
    const { document } = window;
    const row = document.querySelector('.row[data-pick="custom_matcha1"]');
    assert.ok(row, `${rel}: custom_matcha1 row must be injected`);
    assert.equal(row.querySelector('.row__name').textContent, 'Iced Matcha Cooler');
    assert.equal(row.querySelector('.row__price').textContent, '₱59');
    if (rel === 'build/app/index.html') {
      const cb = row.querySelector('input[type="checkbox"]');
      cb.checked = true;
      cb.dispatchEvent(new window.Event('change', { bubbles: true }));
      assert.equal(document.querySelector('#tally .tally__count').textContent, '1');
      assert.equal(document.querySelector('#tally .tally__total').textContent, '₱59');
      // A section-shortcut row (`@drinks`) opens a section; it must not add a
      // phantom drink price to the running total.
      const shortcut = document.querySelector('.row[data-pick="@drinks"]');
      assert.ok(shortcut, 'the @drinks shortcut row must exist');
      const shortcutBox = shortcut.querySelector('input[type="checkbox"]');
      shortcutBox.checked = true;
      shortcutBox.dispatchEvent(new window.Event('change', { bubbles: true }));
      assert.equal(document.querySelector('#tally .tally__count').textContent, '2');
      assert.equal(document.querySelector('#tally .tally__total').textContent, '₱59');
    }
  }
});

test('built storefront applies lazy custom-item photos from the full doc on first peek', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const validImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const freshImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJgggABDw==';
  // updatedAt stamps every staff mutation (same-id photo replace included);
  // the photo mirror fingerprints id@updatedAt:hasImage like the kiosk so a
  // replaced photo cannot hide behind a warm mirror for 10 minutes (B3).
  const customFields = (withPhoto, updatedAt = '2026-12-04T06:00:00.000Z', img = validImg) => ({
    name: { stringValue: 'Iced Matcha Cooler' },
    price: { integerValue: '59' },
    sectionId: { stringValue: 'drinks' },
    subGroupId: { stringValue: 'header_coolers' },
    ...(withPhoto
      ? { imageDataUrl: { stringValue: img } }
      : { hasImage: { booleanValue: true } }),
    createdAt: { stringValue: '2026-12-04T06:00:00.000Z' },
    updatedAt: { stringValue: updatedAt },
  });
  const docFor = (withPhoto, updatedAt, img) => ({
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: {
        mapValue: {
          fields: {
            custom_matcha1: { mapValue: { fields: customFields(withPhoto, updatedAt, img) } },
          },
        },
      },
    },
  });
  const html = readFileSync(join(root, 'build/app/index.html'), 'utf8');
  const bundleMatch = html.match(/<script[^>]*type="module"[^>]*src="([^"]+)"/i)
    || html.match(/<script[^>]*src="([^"]+)"[^>]*type="module"/i);
  assert.ok(bundleMatch, 'index.html must reference a built JS bundle (script type="module")');
  const bundleFile = join(root, 'build', 'app', bundleMatch[1].replace(/^\//, ''));
  assert.ok(existsSync(bundleFile), `index.html: bundle ${bundleMatch[1]} missing from build/app`);
  const scripts = [[null, bundleScriptOf(html, 'build/app/index.html')]];
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://lunabitesanddelights.test/' });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });
  // Primary read is the slim menuPublic doc (photo bytes stripped, hasImage
  // set); the lazy peek loader reads the full menuOverrides doc — once. The
  // fetched bytes are mirrored in sessionStorage, so a second peek must not
  // download the full doc again.
  let fullFetches = 0;
  const fetchedUrls = [];
  window.fetch = async (input) => {
    fetchedUrls.push(String(input));
    if (!String(input).includes('menuPublic')) fullFetches += 1;
    return { ok: true, json: async () => (String(input).includes('menuPublic') ? docFor(false) : docFor(true)) };
  };
  window.eval(scripts[scripts.length - 1][1]);
  await new Promise((r) => setTimeout(r, 20));
  const { document } = window;
  const row = document.querySelector('.row[data-pick="custom_matcha1"]');
  assert.ok(row, 'custom row injected from the slim doc');
  assert.equal(row.getAttribute('data-photo-pending'), '1', 'photo is pending until the lazy full-doc load');

  row.querySelector('.row__peek').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(row.getAttribute('data-photo'), validImg, 'lazy loader unwraps mapValue.fields and applies the photo');
  assert.equal(row.getAttribute('data-photo-pending'), null, 'pending flag clears once the photo lands');
  const panelImg = row.querySelector('.row__photo img');
  assert.ok(panelImg, 'peek panel was created');
  assert.equal(panelImg.getAttribute('src'), validImg);
  assert.equal(fullFetches, 1, 'first peek downloads the photo bytes exactly once');
  assert.ok(
    fetchedUrls.some((u) => u.includes('mask.fieldPaths=' + encodeURIComponent('customItems.custom_matcha1.imageDataUrl'))),
    'the lazy loader requests only the pending photo fields via a Firestore REST field mask',
  );

  // A fresh page load in the same session (back to the storefront) clears
  // the in-page promise cache, so only the sessionStorage mirror can prevent
  // a second full-doc download on the next peek.
  const savedMirror = window.sessionStorage.getItem('luna.storefront.photos');
  assert.ok(savedMirror, 'the fetched photos are mirrored in sessionStorage');
  const dom2 = new JSDOM(html, { runScripts: 'outside-only', url: 'https://lunabitesanddelights.test/' });
  const w2 = dom2.window;
  w2.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });
  w2.sessionStorage.setItem('luna.storefront.photos', savedMirror);
  let fullFetches2 = 0;
  w2.fetch = async (input) => {
    if (!String(input).includes('menuPublic')) fullFetches2 += 1;
    return { ok: true, json: async () => (String(input).includes('menuPublic') ? docFor(false) : docFor(true)) };
  };
  w2.eval(scripts[scripts.length - 1][1]);
  await new Promise((r) => setTimeout(r, 20));
  const row2 = w2.document.querySelector('.row[data-pick="custom_matcha1"]');
  assert.ok(row2, 'custom row injected on the second load');
  assert.equal(row2.getAttribute('data-photo-pending'), '1', 'photo pending again on a fresh page load');
  row2.querySelector('.row__peek').dispatchEvent(new w2.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(row2.getAttribute('data-photo'), validImg, 'mirrored photo applies on the second load');
  assert.equal(fullFetches2, 0, 'second load answers the peek from the mirror, not the network');

  // B3: staff replaces the photo under the same id — the slim doc now carries
  // a newer updatedAt, so the warm mirror must miss and the peek must fetch
  // the fresh bytes instead of serving the stale photo until the TTL lapses.
  const dom3 = new JSDOM(html, { runScripts: 'outside-only', url: 'https://lunabitesanddelights.test/' });
  const w3 = dom3.window;
  w3.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });
  w3.sessionStorage.setItem('luna.storefront.photos', savedMirror);
  let fullFetches3 = 0;
  w3.fetch = async (input) => {
    const url = String(input);
    if (!url.includes('menuPublic')) fullFetches3 += 1;
    return {
      ok: true,
      json: async () => (url.includes('menuPublic')
        ? docFor(false, '2026-12-05T06:00:00.000Z')
        : docFor(true, '2026-12-05T06:00:00.000Z', freshImg)),
    };
  };
  w3.eval(scripts[scripts.length - 1][1]);
  await new Promise((r) => setTimeout(r, 20));
  const row3 = w3.document.querySelector('.row[data-pick="custom_matcha1"]');
  assert.ok(row3, 'custom row injected after the same-id photo replace');
  assert.equal(
    row3.getAttribute('data-photo-updated'),
    '2026-12-05T06:00:00.000Z',
    'the row carries the slim updatedAt for the mirror fingerprint',
  );
  row3.querySelector('.row__peek').dispatchEvent(new w3.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(row3.getAttribute('data-photo'), freshImg, 'replaced photo loads fresh, not the stale mirror bytes');
  assert.equal(fullFetches3, 1, 'stale mirror is bypassed after a same-id replace');
  dom.window.close();
  dom2.window.close();
  dom3.window.close();
});

test('storefront photo loader falls back to the full doc when the masked read yields no photo', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const validImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const slim = {
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: {
        mapValue: {
          fields: {
            custom_matcha1: {
              mapValue: {
                fields: {
                  name: { stringValue: 'Iced Matcha Cooler' },
                  price: { integerValue: '59' },
                  sectionId: { stringValue: 'drinks' },
                  subGroupId: { stringValue: 'header_coolers' },
                  hasImage: { booleanValue: true },
                  createdAt: { stringValue: '2026-12-04T06:00:00.000Z' },
                  updatedAt: { stringValue: '2026-12-04T06:00:00.000Z' },
                },
              },
            },
          },
        },
      },
    },
  };
  const full = {
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: {
        mapValue: {
          fields: {
            custom_matcha1: {
              mapValue: {
                fields: {
                  name: { stringValue: 'Iced Matcha Cooler' },
                  price: { integerValue: '59' },
                  sectionId: { stringValue: 'drinks' },
                  subGroupId: { stringValue: 'header_coolers' },
                  imageDataUrl: { stringValue: validImg },
                  createdAt: { stringValue: '2026-12-04T06:00:00.000Z' },
                  updatedAt: { stringValue: '2026-12-04T06:00:00.000Z' },
                },
              },
            },
          },
        },
      },
    },
  };
  const html = readFileSync(join(root, 'build/app/index.html'), 'utf8');
  const scripts = [[null, bundleScriptOf(html, 'build/app/index.html')]];
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://lunabitesanddelights.test/' });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });
  const urls = [];
  window.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('menuPublic')) return { ok: true, json: async () => slim };
    if (url.includes('mask.fieldPaths=')) return { ok: true, json: async () => ({ fields: { customItems: { mapValue: { fields: {} } } } }) };
    return { ok: true, json: async () => full };
  };
  window.eval(scripts[scripts.length - 1][1]);
  await new Promise((r) => setTimeout(r, 20));
  const row = window.document.querySelector('.row[data-pick="custom_matcha1"]');
  assert.ok(row, 'custom row injected');
  row.querySelector('.row__peek').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(row.getAttribute('data-photo'), validImg, 'fallback full doc supplies the photo');
  assert.ok(urls.some((u) => u.includes('mask.fieldPaths=')), 'masked read attempted first');
  assert.ok(urls.some((u) => u.includes('menuOverrides') && !u.includes('mask.fieldPaths=')), 'full doc fallback fetched');
  dom.window.close();
});

test('storefront photo loader falls back to the full doc when the masked read is partial', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const img1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const img2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJgggABDw==';
  const custom = (withPhoto, img) => ({
    name: { stringValue: 'Iced Matcha Cooler' },
    price: { integerValue: '59' },
    sectionId: { stringValue: 'drinks' },
    subGroupId: { stringValue: 'header_coolers' },
    ...(withPhoto ? { imageDataUrl: { stringValue: img } } : { hasImage: { booleanValue: true } }),
    createdAt: { stringValue: '2026-12-04T06:00:00.000Z' },
    updatedAt: { stringValue: '2026-12-04T06:00:00.000Z' },
  });
  const slim = {
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: {
        mapValue: {
          fields: {
            custom_matcha1: { mapValue: { fields: custom(false) } },
            custom_matcha2: { mapValue: { fields: custom(false) } },
          },
        },
      },
    },
  };
  const partial = {
    fields: {
      customItems: {
        mapValue: {
          fields: { custom_matcha1: { mapValue: { fields: { imageDataUrl: { stringValue: img1 } } } } },
        },
      },
    },
  };
  const full = {
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: {
        mapValue: {
          fields: {
            custom_matcha1: { mapValue: { fields: custom(true, img1) } },
            custom_matcha2: { mapValue: { fields: custom(true, img2) } },
          },
        },
      },
    },
  };
  const html = readFileSync(join(root, 'build/app/index.html'), 'utf8');
  const scripts = [[null, bundleScriptOf(html, 'build/app/index.html')]];
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://lunabitesanddelights.test/' });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });
  const urls = [];
  window.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('menuPublic')) return { ok: true, json: async () => slim };
    if (url.includes('mask.fieldPaths=')) return { ok: true, json: async () => partial };
    return { ok: true, json: async () => full };
  };
  window.eval(scripts[scripts.length - 1][1]);
  await new Promise((r) => setTimeout(r, 20));
  const { document } = window;
  const row1 = document.querySelector('.row[data-pick="custom_matcha1"]');
  const row2 = document.querySelector('.row[data-pick="custom_matcha2"]');
  assert.ok(row1 && row2, 'both custom rows injected');
  row1.querySelector('.row__peek').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(row1.getAttribute('data-photo'), img1, 'masked photo applied');
  assert.equal(row2.getAttribute('data-photo'), img2, 'partial masked read falls back to the full doc for the missing photo');
  assert.equal(row1.getAttribute('data-photo-pending'), null, 'first pending flag clears');
  assert.equal(row2.getAttribute('data-photo-pending'), null, 'second pending flag clears');
  const maskedUrl = urls.find((u) => u.includes('mask.fieldPaths='));
  assert.ok(maskedUrl, 'masked read was attempted');
  assert.ok(maskedUrl.includes('mask.fieldPaths=' + encodeURIComponent('customItems.custom_matcha1.imageDataUrl')), 'first id is masked');
  assert.ok(maskedUrl.includes('mask.fieldPaths=' + encodeURIComponent('customItems.custom_matcha2.imageDataUrl')), 'second id is masked');
  assert.ok(urls.some((u) => u.includes('menuOverrides') && !u.includes('mask.fieldPaths=')), 'full doc fallback fetched');
  dom.window.close();
});

test('storefront photo loader falls back to the full doc when the masked read errors', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const img = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const custom = (withPhoto) => ({
    name: { stringValue: 'Iced Matcha Cooler' },
    price: { integerValue: '59' },
    sectionId: { stringValue: 'drinks' },
    subGroupId: { stringValue: 'header_coolers' },
    ...(withPhoto ? { imageDataUrl: { stringValue: img } } : { hasImage: { booleanValue: true } }),
    createdAt: { stringValue: '2026-12-04T06:00:00.000Z' },
    updatedAt: { stringValue: '2026-12-04T06:00:00.000Z' },
  });
  const slim = {
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: { mapValue: { fields: { custom_matcha1: { mapValue: { fields: custom(false) } } } } },
    },
  };
  const full = {
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: { mapValue: { fields: { custom_matcha1: { mapValue: { fields: custom(true) } } } } },
    },
  };
  const html = readFileSync(join(root, 'build/app/index.html'), 'utf8');
  const scripts = [[null, bundleScriptOf(html, 'build/app/index.html')]];
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://lunabitesanddelights.test/' });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });
  const urls = [];
  window.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('menuPublic')) return { ok: true, json: async () => slim };
    if (url.includes('mask.fieldPaths=')) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, json: async () => full };
  };
  window.eval(scripts[scripts.length - 1][1]);
  await new Promise((r) => setTimeout(r, 20));
  const row = window.document.querySelector('.row[data-pick="custom_matcha1"]');
  assert.ok(row, 'custom row injected');
  row.querySelector('.row__peek').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(row.getAttribute('data-photo'), img, 'full doc fallback supplies the photo after a masked error');
  assert.equal(row.getAttribute('data-photo-pending'), null, 'pending flag clears');
  assert.ok(urls.some((u) => u.includes('mask.fieldPaths=')), 'masked read was attempted');
  assert.ok(urls.some((u) => u.includes('menuOverrides') && !u.includes('mask.fieldPaths=')), 'full doc fallback fetched');
  dom.window.close();
});

test('storefront photo loader skips the field mask for invalid ids and refreshes after an in-page update', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const img1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const img2 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJgggABDw==';
  const custom = (withPhoto, updatedAt, img) => ({
    name: { stringValue: 'Iced Matcha Cooler' },
    price: { integerValue: '59' },
    sectionId: { stringValue: 'drinks' },
    subGroupId: { stringValue: 'header_coolers' },
    ...(withPhoto ? { imageDataUrl: { stringValue: img } } : { hasImage: { booleanValue: true } }),
    createdAt: { stringValue: '2026-12-04T06:00:00.000Z' },
    updatedAt: { stringValue: updatedAt },
  });
  const docFor = (withPhoto, updatedAt, img) => ({
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: { mapValue: { fields: { custom_matcha1: { mapValue: { fields: custom(withPhoto, updatedAt, img) } } } } },
    },
  });
  const html = readFileSync(join(root, 'build/app/index.html'), 'utf8');
  const scripts = [[null, bundleScriptOf(html, 'build/app/index.html')]];
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://lunabitesanddelights.test/' });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });
  let updatedAt = '2026-12-04T06:00:00.000Z';
  let photo = img1;
  const urls = [];
  window.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('menuPublic')) return { ok: true, json: async () => docFor(false, updatedAt) };
    return { ok: true, json: async () => docFor(true, updatedAt, photo) };
  };
  window.eval(scripts[scripts.length - 1][1]);
  await new Promise((r) => setTimeout(r, 20));
  const row = window.document.querySelector('.row[data-pick="custom_matcha1"]');
  assert.ok(row, 'custom row injected');
  row.querySelector('.row__peek').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(row.getAttribute('data-photo'), img1, 'initial photo loads');
  assert.equal(row.getAttribute('data-photo-updated'), '2026-12-04T06:00:00.000Z');
  // Close the peek panel so the next click re-opens it and runs the loader.
  row.querySelector('.row__peek').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  // Advance the clock past the refresh throttle and publish a newer slim doc.
  Object.defineProperty(window.document, 'hidden', { configurable: true, value: false });
  const realNow = window.Date.now.bind(window.Date);
  window.Date.now = () => realNow() + 61000;
  updatedAt = '2026-12-05T06:00:00.000Z';
  photo = img2;
  window.document.dispatchEvent(new window.Event('visibilitychange'));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(row.getAttribute('data-photo-updated'), '2026-12-05T06:00:00.000Z', 'in-page refresh updates the photo fingerprint');
  assert.equal(row.getAttribute('data-photo-pending'), '1', 'in-page refresh marks the changed photo pending');
  row.querySelector('.row__peek').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(row.getAttribute('data-photo'), img2, 'new pending set bypasses the stale mirror and loads the fresh photo');
  assert.equal(row.getAttribute('data-photo-pending'), null, 'pending flag clears after the fresh load');
  assert.equal(urls.filter((u) => u.includes('mask.fieldPaths=')).length, 2, 'masked fetch runs for each photo version');
  dom.window.close();
});

test('storefront photo loader skips the field mask for invalid custom ids', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const img = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const custom = (withPhoto) => ({
    name: { stringValue: 'Odd Id Item' },
    price: { integerValue: '59' },
    sectionId: { stringValue: 'drinks' },
    subGroupId: { stringValue: 'header_coolers' },
    ...(withPhoto ? { imageDataUrl: { stringValue: img } } : { hasImage: { booleanValue: true } }),
    createdAt: { stringValue: '2026-12-04T06:00:00.000Z' },
    updatedAt: { stringValue: '2026-12-04T06:00:00.000Z' },
  });
  const slim = {
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: { mapValue: { fields: { 'custom.bad': { mapValue: { fields: custom(false) } } } } },
    },
  };
  const full = {
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: { mapValue: { fields: { 'custom.bad': { mapValue: { fields: custom(true) } } } } },
    },
  };
  const html = readFileSync(join(root, 'build/app/index.html'), 'utf8');
  const scripts = [[null, bundleScriptOf(html, 'build/app/index.html')]];
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://lunabitesanddelights.test/' });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });
  const urls = [];
  window.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('menuPublic')) return { ok: true, json: async () => slim };
    return { ok: true, json: async () => full };
  };
  window.eval(scripts[scripts.length - 1][1]);
  await new Promise((r) => setTimeout(r, 20));
  const row = window.document.querySelector('.row[data-pick="custom.bad"]');
  assert.ok(row, 'odd-id custom row injected');
  row.querySelector('.row__peek').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(row.getAttribute('data-photo'), img, 'full doc fallback supplies the photo');
  assert.equal(urls.some((u) => u.includes('mask.fieldPaths=')), false, 'invalid id skips the field mask');
  assert.ok(urls.some((u) => u.includes('menuOverrides') && !u.includes('mask.fieldPaths=')), 'full doc fetched directly');
  dom.window.close();
});

test('fetchMenuConfig single-flights concurrent cache callers and caches the shared result', async () => {
  const prevFetch = globalThis.fetch;
  let calls = 0;
  let resolveFetch;
  const payload = {
    fields: {
      items: {
        mapValue: {
          fields: {
            e6: { mapValue: { fields: { outOfStock: { booleanValue: true } } } },
          },
        },
      },
    },
  };
  globalThis.fetch = () => {
    calls += 1;
    return new Promise((resolve) => {
      resolveFetch = () => resolve({ status: 200, ok: true, json: async () => payload });
    });
  };
  try {
    const first = fetchMenuConfig();
    const second = fetchMenuConfig();
    assert.equal(calls, 1, 'overlapping cache-using callers share one fetch');
    resolveFetch();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a.items, { e6: { outOfStock: true } });
    assert.deepEqual(b, a);
    const third = await fetchMenuConfig();
    assert.equal(calls, 1, 'a later call inside the TTL hits the cache, not the network');
    assert.deepEqual(third, a);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('fetchMenuConfig single-flight: a throwOnError joiner rejects on failure instead of inheriting the leader swallow', async () => {
  // Regression (audit finding 4): a second caller got the leader promise
  // verbatim, so a throw-on-error probe joining a plain flight received the
  // swallowed empty shape and could not tell "couldn't load" from an empty
  // menu. Fresh module: the shared caches are warm from earlier tests.
  const fresh = await import(`../../app/src/kiosk/menu-overrides.ts?singleflight-throw=${Date.now()}`);
  const prevFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { status: 500, ok: false, json: async () => ({}) };
  };
  try {
    const plain = fresh.fetchMenuConfig(globalThis.fetch);
    const probe = fresh.fetchMenuConfig(globalThis.fetch, undefined, { throwOnError: true });
    assert.equal(calls, 1, 'both callers still share one flight');
    assert.deepEqual(await plain, { items: {}, customItems: {} }, 'plain caller swallows the failure');
    await assert.rejects(() => probe, /HTTP 500/, 'throwOnError joiner sees the failure, not an empty menu');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('fetchMenuConfig single-flight: a joiner abort resolves empty for plain callers without cancelling the flight', async () => {
  const fresh = await import(`../../app/src/kiosk/menu-overrides.ts?singleflight-abort=${Date.now() + 1}`);
  const prevFetch = globalThis.fetch;
  let calls = 0;
  let resolveFetch;
  const payload = {
    fields: {
      items: { mapValue: { fields: { e6: { mapValue: { fields: { price: { integerValue: '77' } } } } } } },
    },
  };
  globalThis.fetch = () => {
    calls += 1;
    return new Promise((resolve) => {
      resolveFetch = () => resolve({ status: 200, ok: true, json: async () => payload });
    });
  };
  try {
    const controller = new AbortController();
    const leader = fresh.fetchMenuConfig(globalThis.fetch);
    const joiner = fresh.fetchMenuConfig(globalThis.fetch, undefined, { signal: controller.signal });
    assert.equal(calls, 1, 'the joiner shares the flight');
    controller.abort();
    assert.deepEqual(await joiner, { items: {}, customItems: {} }, 'aborted plain joiner resolves empty');
    resolveFetch();
    assert.deepEqual((await leader).items, { e6: { price: 77 } }, 'the flight itself was not cancelled');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('fetchMenuConfig single-flight: a pre-aborted throwOnError joiner rejects promptly without an unhandled flight rejection', async () => {
  const fresh = await import(`../../app/src/kiosk/menu-overrides.ts?singleflight-preaborted=${Date.now() + 2}`);
  const prevFetch = globalThis.fetch;
  let rejectFetch;
  globalThis.fetch = () => new Promise((_resolve, reject) => { rejectFetch = reject; });
  try {
    const controller = new AbortController();
    controller.abort();
    const leader = fresh.fetchMenuConfig(globalThis.fetch);
    const joiner = fresh.fetchMenuConfig(globalThis.fetch, undefined, {
      throwOnError: true,
      signal: controller.signal,
    });
    await assert.rejects(() => joiner, /abort/i, 'pre-aborted throwOnError joiner rejects immediately');
    // The flight later fails; the joiner is already settled, so its mapped
    // rejection must be handled internally (no unhandled rejection) while
    // the leader's own throwOnError mapping still surfaces it.
    const leaderThrow = fresh.fetchMenuConfig(globalThis.fetch, undefined, { throwOnError: true });
    rejectFetch(new Error('network down'));
    await assert.rejects(() => leaderThrow, /network down/);
    assert.deepEqual(await leader, { items: {}, customItems: {} }, 'plain leader swallows the flight failure');
    // One macrotask: any unhandled rejection would have surfaced by now
    // (node --test fails the run on it); reaching here proves it was handled.
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('fetchMenuConfig caches slim and full endpoints independently (no cross-endpoint eviction)', async () => {
  // Fresh module instance: the shared caches are warm from earlier tests.
  const fresh = await import(`../../app/src/kiosk/menu-overrides.ts?per-endpoint=${Date.now()}`);
  const prevFetch = globalThis.fetch;
  const slimEndpoint = fresh.menuPublicEndpoint();
  const fullEndpoint = fresh.menuOverridesEndpoint();
  let slimCalls = 0;
  let fullCalls = 0;
  const docFor = (marker) => ({
    fields: {
      items: {
        mapValue: {
          fields: {
            e6: { mapValue: { fields: { price: { integerValue: String(marker) } } } },
          },
        },
      },
      customItems: { mapValue: { fields: {} } },
    },
  });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('menuPublic')) {
      slimCalls += 1;
      return { status: 200, ok: true, json: async () => docFor(11) };
    }
    fullCalls += 1;
    return { status: 200, ok: true, json: async () => docFor(22) };
  };
  try {
    const slim1 = await fresh.fetchMenuConfig(globalThis.fetch, slimEndpoint);
    assert.deepEqual(slim1.items, { e6: { price: 11 } });
    const full1 = await fresh.fetchMenuConfig(globalThis.fetch, fullEndpoint);
    assert.deepEqual(full1.items, { e6: { price: 22 } });
    const slim2 = await fresh.fetchMenuConfig(globalThis.fetch, slimEndpoint);
    const full2 = await fresh.fetchMenuConfig(globalThis.fetch, fullEndpoint);
    assert.deepEqual(slim2.items, { e6: { price: 11 } }, 'slim entry survives the full fetch');
    assert.deepEqual(full2.items, { e6: { price: 22 } }, 'full entry survives the slim fetch');
    assert.equal(slimCalls, 1, 'slim doc fetched once within the TTL');
    assert.equal(fullCalls, 1, 'full doc fetched once within the TTL');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('fetchPublicMenuConfig reads the slim doc first and falls back to the full doc only when it is empty', async () => {
  const publicDoc = {
    fields: {
      items: {
        mapValue: {
          fields: {
            e6: { mapValue: { fields: { outOfStock: { booleanValue: true } } } },
          },
        },
      },
      customItems: { mapValue: { fields: {} } },
    },
  };
  const fullDoc = {
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: {
        mapValue: {
          fields: {
            custom_matcha1: {
              mapValue: {
                fields: {
                  name: { stringValue: 'Iced Matcha Cooler' },
                  price: { integerValue: '59' },
                  sectionId: { stringValue: 'drinks' },
                },
              },
            },
          },
        },
      },
    },
  };
  const calls = [];
  const fakeFetch = async (url) => {
    const href = String(url);
    calls.push(href);
    if (href.includes('menuPublic')) return { status: 200, ok: true, json: async () => publicDoc };
    return { status: 200, ok: true, json: async () => fullDoc };
  };
  const slim = await fetchPublicMenuConfig(fakeFetch);
  assert.deepEqual(slim.items, { e6: { outOfStock: true } });
  assert.equal(calls.length, 1, 'a non-empty slim doc never fetches the full photo-bearing doc');
  assert.ok(calls[0].includes('menuPublic'), 'first fetch targets the slim endpoint');

  calls.length = 0;
  const missingPublicFetch = async (url) => {
    const href = String(url);
    calls.push(href);
    if (href.includes('menuPublic')) return { status: 404, ok: false, json: async () => ({}) };
    return { status: 200, ok: true, json: async () => fullDoc };
  };
  const fellBack = await fetchPublicMenuConfig(missingPublicFetch, { bypassCache: true });
  assert.equal(fellBack.customItems.custom_matcha1?.name, 'Iced Matcha Cooler', 'missing slim doc falls back to the full doc');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes('menuOverrides'), 'fallback targets the full endpoint');
});

test('fetchMenuConfig negative-caches a missing slim doc briefly, then refetches after the window', async () => {
  // Fresh module instance: caches are module-level and warm from earlier tests.
  const fresh = await import(`../../app/src/kiosk/menu-overrides.ts?neg-cache=${Date.now()}`);
  const prevFetch = globalThis.fetch;
  const slimEndpoint = fresh.menuPublicEndpoint();
  const fullEndpoint = fresh.menuOverridesEndpoint();
  let slimCalls = 0;
  const docFor = (marker) => ({
    fields: {
      items: {
        mapValue: {
          fields: {
            e6: { mapValue: { fields: { price: { integerValue: String(marker) } } } },
          },
        },
      },
      customItems: { mapValue: { fields: {} } },
    },
  });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('menuPublic')) {
      slimCalls += 1;
      // Unwritten slim doc: 404 on the first probe, then present with data
      // (a staff mutation wrote config/menuPublic; reads never seed it, P-4).
      // (Audit M5: the bypass call below no longer consumes a probe, so the
      // seed threshold is the first probe only.)
      if (slimCalls <= 1) return { status: 404, ok: false, json: async () => ({}) };
      return { status: 200, ok: true, json: async () => docFor(11) };
    }
    return { status: 200, ok: true, json: async () => docFor(22) };
  };
  try {
    // First call probes the slim doc (404) and falls back to the full doc.
    const first = await fresh.fetchPublicMenuConfig(globalThis.fetch);
    assert.deepEqual(first.items, { e6: { price: 22 } }, 'missing slim doc falls back to the full doc');
    assert.equal(slimCalls, 1);
    // Repeat calls inside the negative-cache window must not re-probe the
    // slim endpoint: each probe used to re-download the full ~900 KB doc.
    const second = await fresh.fetchPublicMenuConfig(globalThis.fetch);
    assert.deepEqual(second.items, { e6: { price: 22 } });
    assert.equal(slimCalls, 1, 'the 404 is negative-cached within the window');
    // Audit M5: a bypassCache caller (checkout price-mismatch recovery) no
    // longer re-probes a slim doc known-404 within the window — the full doc
    // is still fetched fresh below, so freshness is preserved without the
    // extra 404 + ~900 KB fallback download per recovery attempt.
    assert.equal(fresh.isMenuPublicMissingCached(slimEndpoint), true);
    const bypassed = await fresh.fetchPublicMenuConfig(globalThis.fetch, { bypassCache: true });
    assert.deepEqual(bypassed.items, { e6: { price: 22 } }, 'bypass still returns the fresh full doc');
    assert.equal(slimCalls, 1, 'bypassCache honors the slim-doc negative cache within the window');
    // On a fresh module instance (empty caches) the now-present slim doc is
    // trusted directly, without touching the full doc.
    const fresh2 = await import(`../../app/src/kiosk/menu-overrides.ts?neg-cache2=${Date.now() + 1}`);
    const seeded = await fresh2.fetchPublicMenuConfig(globalThis.fetch);
    assert.deepEqual(seeded.items, { e6: { price: 11 } }, 'present slim doc is trusted without the fallback');
    void fullEndpoint;
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('mergeSlimCustomMenuItems applies slim prices, preserves known photos, and drops deleted items', () => {
  const imgA = 'data:image/webp;base64,AAAA';
  const current = {
    custom_a: { id: 'custom_a', name: 'Dish A', description: '', price: 50, sectionId: 'extras', imageDataUrl: imgA, createdAt: '', updatedAt: '' },
    custom_b: { id: 'custom_b', name: 'Dish B', description: '', price: 60, sectionId: 'extras', imageDataUrl: 'data:image/webp;base64,BBBB', createdAt: '', updatedAt: '' },
    custom_e: { id: 'custom_e', name: 'Dish E', description: '', price: 65, sectionId: 'extras', imageDataUrl: 'data:image/webp;base64,EEEE', createdAt: '', updatedAt: '' },
  };
  const merged = mergeSlimCustomMenuItems(current, {
    custom_a: { id: 'custom_a', name: 'Dish A', description: '', price: 55, sectionId: 'extras', hasImage: true, createdAt: '', updatedAt: '', outOfStock: true },
    custom_c: { id: 'custom_c', name: 'Dish C', description: '', price: 70, sectionId: 'extras', createdAt: '', updatedAt: '' },
    // Server photo exists but this device never knew its bytes: the merged
    // item must keep hasImage (with no imageDataUrl) so an edit omits the
    // photo key on save instead of deleting the server photo.
    custom_d: { id: 'custom_d', name: 'Dish D', description: '', price: 80, sectionId: 'extras', hasImage: true, createdAt: '', updatedAt: '' },
    // Slim item without hasImage: the server item has no photo, so a
    // locally stale photo must be dropped, not resurrected.
    custom_e: { id: 'custom_e', name: 'Dish E', description: '', price: 66, sectionId: 'extras', createdAt: '', updatedAt: '' },
  });
  assert.equal(merged.custom_a.price, 55, 'slim price wins');
  assert.equal(merged.custom_a.outOfStock, true, 'slim stock flag wins');
  assert.equal(merged.custom_a.imageDataUrl, imgA, 'locally known photo survives the slim response');
  assert.equal('hasImage' in merged.custom_a, false, 'known photo: flag stripped from the full shape');
  assert.equal(merged.custom_b, undefined, 'items absent from the slim map were deleted');
  assert.equal(merged.custom_c.price, 70);
  assert.equal('imageDataUrl' in merged.custom_c, false);
  assert.equal(merged.custom_d.hasImage, true, 'unknown server photo keeps its hasImage flag');
  assert.equal('imageDataUrl' in merged.custom_d, false, 'unknown server photo has no local bytes');
  assert.equal('imageDataUrl' in merged.custom_e, false, 'photo-less slim item drops the locally stale photo');
  assert.equal('hasImage' in merged.custom_e, false);
});

test('staff photo upload guard rejects oversized and non-image files before decode', () => {
  assert.doesNotThrow(() => assertImageFileWithinLimits({ type: 'image/jpeg', size: 1024 }));
  assert.throws(
    () => assertImageFileWithinLimits({ type: 'image/jpeg', size: MAX_IMAGE_FILE_BYTES + 1 }),
    /too large/,
  );
  assert.throws(
    () => assertImageFileWithinLimits({ type: 'application/pdf', size: 1024 }),
    /choose a JPG, PNG, or WebP/,
  );
});

test('kiosk menu refresh clears stale overrides and custom cards when the live config becomes verified-empty', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const file = join(root, 'build', 'app', 'kiosk', 'menu', 'index.html');
  assert.ok(existsSync(file), 'build/app/kiosk/menu/index.html must exist after build');
  const html = readFileSync(file, 'utf8');
  const scripts = [...html.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"/gi)].map((m) => m[1]);
  const pageScript = scripts.find((s) => s.includes('/menu.astro')) || scripts[scripts.length - 1];
  assert.ok(pageScript, 'kiosk menu page must reference its module script');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://lunabitesanddelights.test/kiosk/menu/' });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} });
  window.CSS = { escape: (s) => String(s) };
  let phase = 'overrides';
  const nonEmpty = {
    fields: {
      items: {
        mapValue: {
          fields: {
            c3: { mapValue: { fields: { price: { integerValue: '198' } } } },
            e6: { mapValue: { fields: { outOfStock: { booleanValue: true } } } },
          },
        },
      },
      customItems: {
        mapValue: {
          fields: {
            custom_matcha1: {
              mapValue: {
                fields: {
                  name: { stringValue: 'Iced Matcha Cooler' },
                  price: { integerValue: '59' },
                  sectionId: { stringValue: 'drinks' },
                  subGroupId: { stringValue: 'header_coolers' },
                  createdAt: { stringValue: '2026-12-04T06:00:00.000Z' },
                },
              },
            },
          },
        },
      },
    },
  };
  const empty = {
    fields: {
      items: { mapValue: { fields: {} } },
      customItems: { mapValue: { fields: {} } },
    },
  };
  const fetchStub = async () => ({ status: 200, ok: true, json: async () => (phase === 'overrides' ? nonEmpty : empty) });
  window.fetch = fetchStub;
  const waitFor = async (fn, ms = 1500) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(fn(), 'condition not met before timeout');
  };
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    sessionStorage: globalThis.sessionStorage,
    localStorage: globalThis.localStorage,
    CustomEvent: globalThis.CustomEvent,
    Event: globalThis.Event,
    CSS: globalThis.CSS,
    fetch: globalThis.fetch,
    getComputedStyle: globalThis.getComputedStyle,
  };
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.location = window.location;
  globalThis.sessionStorage = window.sessionStorage;
  globalThis.localStorage = window.localStorage;
  globalThis.CustomEvent = window.CustomEvent;
  globalThis.Event = window.Event;
  globalThis.CSS = window.CSS;
  globalThis.fetch = fetchStub;
  globalThis.getComputedStyle = window.getComputedStyle.bind(window);
  try {
    const scriptUrl = pathToFileURL(join(root, 'build', 'app', pageScript.replace(/^\//, ''))).href;
    await import(`${scriptUrl}?test=${Date.now()}`);
    await waitFor(() => window.document.querySelector('.card[data-item="c3"] .price')?.textContent === '₱198');
    assert.equal(window.document.querySelector('.card[data-item="e6"]').hidden, true, 'e6 hidden by out-of-stock override');
    assert.ok(window.document.querySelector('[data-custom-card][data-item="custom_matcha1"]'), 'custom card injected');

    phase = 'empty';
    const ps = new window.Event('pageshow');
    Object.defineProperty(ps, 'persisted', { value: true });
    window.dispatchEvent(ps);

    await waitFor(() => window.document.querySelector('.card[data-item="c3"] .price')?.textContent === '₱169');
    assert.equal(window.document.querySelector('.card[data-item="e6"]').hidden, false, 'restocked row is visible again');
    assert.equal(window.document.querySelector('[data-custom-card]'), null, 'deleted custom card is removed');
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.location = prev.location;
    globalThis.sessionStorage = prev.sessionStorage;
    globalThis.localStorage = prev.localStorage;
    globalThis.CustomEvent = prev.CustomEvent;
    globalThis.Event = prev.Event;
    globalThis.CSS = prev.CSS;
    globalThis.fetch = prev.fetch;
    globalThis.getComputedStyle = prev.getComputedStyle;
    dom.window.close();
  }
});
