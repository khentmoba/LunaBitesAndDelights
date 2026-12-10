import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { menuSections, priceOf } from '../../app/src/data/menu.ts';

/// app/src/data/menu.ts is the one menu the storefront prints and the kiosk
/// and staff screens charge from. These checks keep it self-consistent.

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('preselect resolves labelled multi-select picks to ready cart lines (L3)', async () => {
  const { resolvePicks } = await import('../../app/src/kiosk/preselect.ts');
  // f4 = Buy 1 Take 1 French Fries, allowMultiSelect, maxSelect 2, base ₱50.
  const ready = resolvePicks(['f4#Cheese,BBQ'], Date.now());
  assert.equal(ready.needsChoice.length, 0, 'valid multi label must not fall to needsChoice');
  assert.equal(ready.ready.length, 1);
  assert.equal(ready.ready[0].variant, 'Cheese,BBQ');
  assert.equal(ready.ready[0].price, 50, 'variant prices are 0, so price = base + sum');

  const dupes = resolvePicks(['f4#Cheese,Cheese'], Date.now());
  assert.equal(dupes.ready.length, 1, 'duplicates collapse');
  assert.equal(dupes.ready[0].variant, 'Cheese');

  const overLimit = resolvePicks(['f4#Cheese,BBQ,Sour Cream'], Date.now());
  assert.equal(overLimit.ready.length, 0, 'over maxSelect falls to needsChoice');
  assert.equal(overLimit.needsChoice.length, 1);

  const bogus = resolvePicks(['f4#Nope'], Date.now());
  assert.equal(bogus.ready.length, 0);
  assert.equal(bogus.needsChoice.length, 1);

  // f3 (Large Fries) is allowMultiSelect with NO maxSelect: the server
  // catalog defaults missing maxSelect to 1, so a two-label pick must fall
  // to needsChoice (validateAndPriceItems would reject it), while a
  // single-label pick resolves.
  const f3Two = resolvePicks(['f3#Cheese,BBQ'], Date.now());
  assert.equal(f3Two.ready.length, 0, 'f3 two-label pick exceeds server default maxSelect=1');
  assert.equal(f3Two.needsChoice.length, 1);
  const f3One = resolvePicks(['f3#Cheese'], Date.now());
  assert.equal(f3One.ready.length, 1);
  assert.equal(f3One.ready[0].variant, 'Cheese');
  assert.equal(f3One.ready[0].price, 75);

  // Unlabelled multi-select still needs a choice (unchanged behaviour).
  const unlabelled = resolvePicks(['f4'], Date.now());
  assert.equal(unlabelled.ready.length, 0);
  assert.equal(unlabelled.needsChoice.length, 1);
});

test('every menu item has a unique id, a price, and a photo that ships', () => {
  const ids = new Set();
  for (const section of menuSections) {
    for (const item of section.items) {
      if (item.isHeader) continue;
      assert.ok(!ids.has(item.id), `duplicate menu id ${item.id}`);
      ids.add(item.id);
      // Multi-select flavours are free picks on a priced item; otherwise each variant is the price.
      const prices = item.variants?.length && !item.allowMultiSelect ? item.variants.map((v) => v.price) : [item.price];
      for (const p of prices) assert.ok(Number.isInteger(p) && p > 0, `${item.id} has price ${p}`);
      for (const v of item.variants ?? []) assert.ok(Number.isInteger(v.price) && v.price >= 0, `${item.id} ${v.label} has price ${v.price}`);
      if (item.imageUrl) {
        assert.ok(existsSync(join(root, 'app', 'public', 'kiosk', item.imageUrl)), `${item.id}: app/public/kiosk/${item.imageUrl} is missing`);
      }
    }
  }
  assert.ok(ids.size > 50, `only ${ids.size} menu items`);
});

test('priceOf reads item and variant prices and rejects unknown ones', () => {
  assert.equal(priceOf('s1', 'Solo'), 60);
  assert.equal(priceOf('b1'), 55);
  assert.throws(() => priceOf('nope'), /Unknown menu item/);
  assert.throws(() => priceOf('s1', 'Made up'), /Unknown variant/);
  assert.throws(() => priceOf('s1'), /no single price/);
  // Multi-select flavour variants are priced 0 (the base price carries the
  // line), so naming one must throw instead of silently returning ₱0.
  assert.throws(() => priceOf('f3', 'Cheese'), /multi-select/);
  assert.throws(() => priceOf('f4', 'Cheese'), /multi-select/);
  // …but the bare base price of a multi-select item is still its single price.
  assert.equal(priceOf('f3'), 75);
});
