const test = require('node:test');
const assert = require('node:assert/strict');

const {
  applyMenuOverrideMutation,
  buildOverridesByName,
  normalizeMenuOverrides,
} = require('../lib/menu/overrides');
const { validateAndPriceItems } = require('../lib/payments/create_checkout');
const { normalizeRequestItemsForFingerprint } = require('../lib/orders/place_order');

test('applyMenuOverrideMutation toggles outOfStock, updates prices, and prunes defaults', () => {
  const step1 = applyMenuOverrideMutation({}, { itemId: 'e6', outOfStock: true });
  assert.deepEqual(step1.nextItems, { e6: { outOfStock: true } });

  const step2 = applyMenuOverrideMutation(step1.nextItems, { itemId: 'c3', price: 198 });
  assert.deepEqual(step2.nextItems, {
    e6: { outOfStock: true },
    c3: { price: 198 },
  });

  // Restoring default price (169) prunes the c3 entry cleanly.
  const step3 = applyMenuOverrideMutation(step2.nextItems, { itemId: 'c3', price: 169 });
  assert.deepEqual(step3.nextItems, { e6: { outOfStock: true } });

  // Restoring in-stock prunes e6 cleanly.
  const step4 = applyMenuOverrideMutation(step3.nextItems, { itemId: 'e6', outOfStock: false });
  assert.deepEqual(step4.nextItems, {});
});

test('applyMenuOverrideMutation handles variant prices and rejects invalid payloads', () => {
  const updated = applyMenuOverrideMutation({}, { itemId: 's1', variantPrices: { Solo: 70 } });
  assert.deepEqual(updated.nextItems, { s1: { variantPrices: { Solo: 70 } } });

  const reset = applyMenuOverrideMutation(updated.nextItems, { itemId: 's1', variantPrices: { Solo: null } });
  assert.deepEqual(reset.nextItems, {});

  assert.throws(() => applyMenuOverrideMutation({}, { itemId: 'unknown', outOfStock: true }), /Unknown menu item/);
  assert.throws(() => applyMenuOverrideMutation({}, { itemId: 'c3', price: 0 }), /whole peso/);
  assert.throws(() => applyMenuOverrideMutation({}, { itemId: 'c3', price: 12.5 }), /whole peso/);
  assert.throws(() => applyMenuOverrideMutation({}, { itemId: 's1', price: 70 }), /variant prices/);
  assert.throws(() => applyMenuOverrideMutation({}, { itemId: 'c3', variantPrices: { Solo: 70 } }), /does not use variant prices/);
  assert.throws(() => applyMenuOverrideMutation({}, { itemId: 's1', variantPrices: { Fake: 70 } }), /Unknown variant/);
});

test('validateAndPriceItems enforces out-of-stock rejection and overridden prices', () => {
  const overrides = normalizeMenuOverrides({
    e6: { outOfStock: true },
    c3: { price: 198 },
    s1: { variantPrices: { Solo: 70 } },
  });
  const overridesByName = buildOverridesByName(overrides);

  // Rejects out-of-stock item when rejectOutOfStock is true (placeOrder).
  assert.throws(
    () => validateAndPriceItems([{ name: 'Choco Oreo Ice Cream', price: 65, quantity: 1 }], {
      overridesByName,
      rejectOutOfStock: true,
    }),
    /out of stock/,
  );

  // Allows already-persisted order items on checkout retry when rejectOutOfStock is false.
  const retry = validateAndPriceItems([{ name: 'Choco Oreo Ice Cream', price: 65, quantity: 1 }], {
    overridesByName,
    rejectOutOfStock: false,
  });
  assert.equal(retry.total, 65);

  // Enforces overridden price (198) and rejects stale base price (169) on placeOrder.
  const priced = validateAndPriceItems([{ name: 'Couple Snack Combo', price: 198, quantity: 2 }], {
    overridesByName,
    rejectOutOfStock: true,
  });
  assert.equal(priced.total, 396);

  assert.throws(
    () => validateAndPriceItems([{ name: 'Couple Snack Combo', price: 169, quantity: 1 }], {
      overridesByName,
      rejectOutOfStock: true,
    }),
    /Price mismatch/,
  );

  // Allows base price fallback on checkout retry for orders created before price edit.
  const fallback = validateAndPriceItems([{ name: 'Couple Snack Combo', price: 169, quantity: 1 }], {
    overridesByName,
    rejectOutOfStock: false,
    allowBasePriceFallback: true,
  });
  assert.equal(fallback.total, 169);

  // Enforces overridden variant price on Shawarma Wrap (Solo: 70).
  const wrap = validateAndPriceItems([{ name: 'Shawarma Wrap', variant: 'Solo', price: 70, quantity: 1 }], {
    overridesByName,
    rejectOutOfStock: true,
  });
  assert.equal(wrap.total, 70);

  // D1 regression: server-priced orders (priceVerified: true) placed at an override price (198 or Solo 70)
  // remain payable even after the override is changed to a new price (250 / 85) or reset to base.
  const changedOverrides = buildOverridesByName(normalizeMenuOverrides({
    c3: { price: 250 },
    s1: { variantPrices: { Solo: 85 } },
  }));
  const movedSingle = validateAndPriceItems([{ name: 'Couple Snack Combo', price: 198, quantity: 1 }], {
    overridesByName: changedOverrides,
    rejectOutOfStock: false,
    trustServerPricedItems: true,
  });
  assert.equal(movedSingle.total, 198);

  const resetSingle = validateAndPriceItems([{ name: 'Couple Snack Combo', price: 198, quantity: 1 }], {
    overridesByName: {},
    rejectOutOfStock: false,
    trustServerPricedItems: true,
  });
  assert.equal(resetSingle.total, 198);

  const movedVariant = validateAndPriceItems([{ name: 'Shawarma Wrap', variant: 'Solo', price: 70, quantity: 1 }], {
    overridesByName: changedOverrides,
    rejectOutOfStock: false,
    trustServerPricedItems: true,
  });
  assert.equal(movedVariant.total, 70);

  // Still rejects unknown items, unknown variants, and out-of-range prices even when trustServerPricedItems is true.
  assert.throws(
    () => validateAndPriceItems([{ name: 'Shawarma Wrap', variant: 'Invalid', price: 70, quantity: 1 }], {
      overridesByName: {},
      rejectOutOfStock: false,
      trustServerPricedItems: true,
    }),
    /Invalid variant/,
  );
  assert.throws(
    () => validateAndPriceItems([{ name: 'Couple Snack Combo', price: 0, quantity: 1 }], {
      overridesByName: {},
      rejectOutOfStock: false,
      trustServerPricedItems: true,
    }),
    /Price mismatch/,
  );
});

test('normalizeRequestItemsForFingerprint normalizes valid retries and rejects malformed payloads', () => {
  assert.deepEqual(
    normalizeRequestItemsForFingerprint([{ name: ' Couple Snack Combo ', variant: '', price: 198, quantity: 2 }]),
    [{ name: 'Couple Snack Combo', variant: '', price: 198, quantity: 2 }],
  );
  assert.equal(normalizeRequestItemsForFingerprint([]), null);
  assert.equal(normalizeRequestItemsForFingerprint([{ name: '', price: 198, quantity: 1 }]), null);
  assert.equal(normalizeRequestItemsForFingerprint([{ name: 'Couple Snack Combo', price: 0, quantity: 1 }]), null);
});
