import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { menuSections } from '../../app/src/data/menu.ts';
import {
  effectiveMenuItem,
  parseFirestoreOverridesDoc,
  syncCartWithOverrides,
} from '../../app/src/kiosk/menu-overrides.ts';
import { resolvePicks } from '../../app/src/kiosk/preselect.ts';
import {
  countOverrideStats,
  filterMenuCatalog,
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
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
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
  }
});
