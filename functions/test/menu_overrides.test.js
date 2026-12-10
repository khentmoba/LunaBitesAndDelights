const test = require('node:test');
const assert = require('node:assert/strict');

const {
  applyDeleteCustomMenuItem,
  applyMenuOverrideMutation,
  applySaveCustomMenuItem,
  buildCustomItemsByName,
  buildMenuPublicCustomItems,
  buildMenuPublicState,
  buildOverridesByName,
  normalizeCustomMenuItems,
  normalizeMenuOverrides,
  updateMenuOverride,
  saveCustomMenuItem,
  deleteCustomMenuItem,
} = require('../lib/menu/overrides');
const { validateAndPriceItems } = require('../lib/payments/create_checkout');
const { normalizeRequestItemsForFingerprint } = require('../lib/orders/place_order');
const { getActiveOrders, updateOrderStatus } = require('../lib/orders/kds');
const { getSalesAnalytics } = require('../lib/reporting/analytics');
const { getLifetimeSalesReport } = require('../lib/reporting/lifetime_report');
const { placeOrder } = require('../lib/orders/place_order');
const { updateOrderFees } = require('../lib/orders/fees');
const { submitFeedback, updateFeedbackStatus } = require('../lib/feedback/notes');
const { verifyCheckoutPayment } = require('../lib/payments/verify_payment');
const { getOrderStatus } = require('../lib/orders/order_status');

// firebase-functions v2 exports keep the resolved options on the callable
// (`__endpoint.timeoutSeconds`); pin the F4/F3 headroom so a refactor that
// drops it fails loudly instead of reintroducing the client/server race.
// The F3 mutations pair a 60s client deadline (kds.ts, notes.ts,
// menu-manager.ts) and must outlive it server-side. submitFeedback and
// verifyCheckoutPayment pair tight 45s client aborts and must not rely on
// the 60s platform default (submitFeedback awaits Telegram delivery after
// saving; verifyCheckoutPayment settles against PayMongo).
const TIMED_CALLABLES = {
  getActiveOrders, getSalesAnalytics, getLifetimeSalesReport, placeOrder,
  updateOrderStatus, updateOrderFees, submitFeedback, verifyCheckoutPayment,
  updateFeedbackStatus, getOrderStatus,
  updateMenuOverride, saveCustomMenuItem, deleteCustomMenuItem,
};
for (const [name, fn] of Object.entries(TIMED_CALLABLES)) {
  test(`${name} keeps a 120s server timeout above the 60s client deadline (F4/F3)`, () => {
    assert.equal(fn.__endpoint.timeoutSeconds, 120, `${name} timeoutSeconds`);
  });
}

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

test('applySaveCustomMenuItem and applyDeleteCustomMenuItem validate create, edit, and delete', () => {
  const validImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const now = '2026-12-04T06:00:00.000Z';

  const created = applySaveCustomMenuItem({}, {
    name: 'Iced Matcha Cooler',
    price: 59,
    sectionId: 'drinks',
    subGroupId: 'header_coolers',
    description: 'Sweet matcha over crushed ice',
    imageDataUrl: validImg,
  }, now);
  assert.match(created.item.id, /^custom_/);
  assert.equal(created.item.name, 'Iced Matcha Cooler');
  assert.equal(created.item.sectionId, 'drinks');
  assert.equal(created.item.subGroupId, 'header_coolers');
  assert.equal(created.item.imageDataUrl, validImg);

  // Editing existing custom item preserves id and updates price/section.
  const edited = applySaveCustomMenuItem(created.nextCustomItems, {
    id: created.item.id,
    name: 'Iced Matcha Cooler',
    price: 69,
    sectionId: 'extras',
    description: 'Updated desc',
    imageDataUrl: null,
  }, '2026-12-04T06:05:00.000Z');
  assert.equal(edited.item.id, created.item.id);
  assert.equal(edited.item.price, 69);
  assert.equal(edited.item.sectionId, 'extras');
  assert.equal(edited.item.subGroupId, undefined);
  assert.equal(edited.item.imageDataUrl, undefined);

  // Rejects duplicate name against built-in menu or another custom item.
  assert.throws(
    () => applySaveCustomMenuItem(created.nextCustomItems, {
      name: 'couple snack combo',
      price: 150,
      sectionId: 'combos',
    }, now),
    /already on the built-in menu/,
  );
  assert.throws(
    () => applySaveCustomMenuItem(created.nextCustomItems, {
      name: 'iced matcha cooler',
      price: 59,
      sectionId: 'drinks',
    }, now),
    /Another custom item/,
  );

  // Rejects SVG data URLs, invalid sections, and invalid prices.
  assert.throws(
    () => applySaveCustomMenuItem({}, {
      name: 'Bad Photo Item',
      price: 50,
      sectionId: 'extras',
      imageDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    }, now),
    /WebP, JPEG, or PNG/,
  );
  assert.throws(
    () => applySaveCustomMenuItem({}, {
      name: 'Bad Section Item',
      price: 50,
      sectionId: 'nonexistent',
    }, now),
    /Unknown menu section/,
  );
  assert.throws(
    () => applySaveCustomMenuItem({}, {
      name: 'Coolers',
      price: 50,
      sectionId: 'drinks',
    }, now),
    /section heading/,
  );

  const deleted = applyDeleteCustomMenuItem(edited.nextCustomItems, { itemId: created.item.id });
  assert.deepEqual(deleted.nextCustomItems, {});
  assert.throws(
    () => applyDeleteCustomMenuItem({}, { itemId: created.item.id }),
    /not found/,
  );
});

test('buildMenuPublicState strips base64 photos for the storefront slim doc', () => {
  const img = `data:image/webp;base64,${'A'.repeat(64)}`;
  const customItems = normalizeCustomMenuItems({
    custom_photo1: {
      id: 'custom_photo1', name: 'Photo Dish', description: 'With photo', price: 59,
      sectionId: 'drinks', subGroupId: 'header_coolers', imageDataUrl: img,
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    },
    custom_plain1: {
      id: 'custom_plain1', name: 'Plain Dish', description: '', price: 49,
      sectionId: 'extras', outOfStock: true,
      createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z',
    },
  });
  assert.equal(customItems.custom_photo1.imageDataUrl, img, 'fixture item carries a photo');

  const pub = buildMenuPublicState({ e6: { outOfStock: true } }, customItems);
  assert.deepEqual(pub.items, { e6: { outOfStock: true } });
  assert.equal('imageDataUrl' in pub.customItems.custom_photo1, false, 'photo bytes never reach the slim doc');
  assert.equal(pub.customItems.custom_photo1.hasImage, true);
  assert.equal(pub.customItems.custom_photo1.name, 'Photo Dish');
  assert.equal(pub.customItems.custom_photo1.price, 59);
  assert.equal(pub.customItems.custom_photo1.subGroupId, 'header_coolers');
  assert.equal('hasImage' in pub.customItems.custom_plain1, false, 'photoless items get no hasImage flag');
  assert.equal(pub.customItems.custom_plain1.outOfStock, true);
  assert.ok(!JSON.stringify(pub).includes('base64'), 'no base64 payload anywhere in the slim state');
  assert.equal(buildMenuPublicCustomItems({}).custom_photo1, undefined);
});

test('staff mutation responses use the slim custom-items projection (no photo bytes)', () => {
  const img = `data:image/webp;base64,${'A'.repeat(64)}`;
  const customItems = normalizeCustomMenuItems({
    custom_photo1: {
      id: 'custom_photo1', name: 'Photo Dish', description: '', price: 59,
      sectionId: 'drinks', subGroupId: 'header_coolers', imageDataUrl: img,
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    },
  });
  // The updateMenuOverride / saveCustomMenuItem / deleteCustomMenuItem
  // handlers return buildMenuPublicCustomItems(result.customItems); the
  // saved item itself stays full so the staff form keeps its new photo.
  const responseCustomItems = buildMenuPublicCustomItems(customItems);
  assert.ok(!JSON.stringify(responseCustomItems).includes('data:image'), 'no image data URLs in mutation responses');
  assert.equal(responseCustomItems.custom_photo1.hasImage, true);
  assert.equal(responseCustomItems.custom_photo1.price, 59);
});

test('generated catalog carries multi-select flavour data for server pricing', () => {
  const { MENU_ITEM_CATALOG } = require('../lib/menu/overrides');
  assert.deepEqual(MENU_ITEM_CATALOG.c_3for100.multiSelect, {
    maxSelect: 3,
    variantPrices: {
      'Purple Taro': 0,
      'Cookies N Cream': 0,
      'Dark Chocolate': 0,
      'Black Forest': 0,
      'Leche Flan': 0,
      Strawberry: 0,
      'Rocky Road': 0,
      'Choco Kisses': 0,
    },
  });
  assert.equal(MENU_ITEM_CATALOG.f4.multiSelect.maxSelect, 2, 'Buy 1 Take 1 Fries picks 2 flavours');
  assert.equal(MENU_ITEM_CATALOG.f3.multiSelect.maxSelect, 1, 'Large Fries defaults to 1 flavour');
  // Multi-select entries are base-price items for staff overrides, not
  // variant-priced items: staff can still override the bundle base price.
  assert.equal(MENU_ITEM_CATALOG.c_3for100.variantPrices, undefined);
  assert.equal(MENU_ITEM_CATALOG.c_3for100.price, 100);
  const overridden = normalizeMenuOverrides({ c_3for100: { price: 90 } });
  assert.deepEqual(overridden, { c_3for100: { price: 90 } });
});

test('validateAndPriceItems enforces custom item prices, out-of-stock, and server-verified checkout retries', () => {
  const customItems = normalizeCustomMenuItems({
    custom_matcha1: {
      id: 'custom_matcha1',
      name: 'Iced Matcha Cooler',
      description: 'Cold matcha',
      price: 59,
      sectionId: 'drinks',
      subGroupId: 'header_coolers',
    },
    custom_oos1: {
      id: 'custom_oos1',
      name: 'Sold Out Special',
      description: '',
      price: 99,
      sectionId: 'extras',
      outOfStock: true,
    },
  });
  const customItemsByName = buildCustomItemsByName(customItems);

  const priced = validateAndPriceItems([{ name: 'Iced Matcha Cooler', price: 59, quantity: 2 }], {
    customItemsByName,
    customItemsById: customItems,
    rejectOutOfStock: true,
  });
  assert.equal(priced.total, 118);

  // D2 regression: renamed custom item still resolves via stable menuItemId and stores canonical name.
  const renamed = validateAndPriceItems(
    [{ menuItemId: 'custom_matcha1', name: 'Old Matcha Name', price: 59, quantity: 1 }],
    {
      customItemsByName,
      customItemsById: customItems,
      rejectOutOfStock: true,
    },
  );
  assert.equal(renamed.items[0].name, 'Iced Matcha Cooler');
  assert.equal(renamed.total, 59);
  assert.throws(
    () => validateAndPriceItems([{ name: 'Iced Matcha Cooler', price: 49, quantity: 1 }], {
      customItemsByName,
      rejectOutOfStock: true,
    }),
    /Price mismatch/,
  );

  assert.throws(
    () => validateAndPriceItems([{ name: 'Sold Out Special', price: 99, quantity: 1 }], {
      customItemsByName,
      rejectOutOfStock: true,
    }),
    /out of stock/,
  );

  // Already-placed server-verified order remains payable even if custom item is later deleted.
  const deletedCustomCheckout = validateAndPriceItems([{ name: 'Iced Matcha Cooler', price: 59, quantity: 1 }], {
    customItemsByName: {},
    rejectOutOfStock: false,
    trustServerPricedItems: true,
  });
  assert.equal(deletedCustomCheckout.total, 59);
});

test('applyCustomMenuOverrideMutation validates and updates custom item price and outOfStock', () => {
  const { applyCustomMenuOverrideMutation } = require('../lib/menu/overrides');
  const base = {
    custom_matcha1: {
      id: 'custom_matcha1',
      name: 'Iced Matcha Cooler',
      description: '',
      price: 59,
      sectionId: 'drinks',
      subGroupId: 'header_coolers',
      createdAt: '2026-12-04T06:00:00.000Z',
      updatedAt: '2026-12-04T06:00:00.000Z',
    },
  };
  const updated = applyCustomMenuOverrideMutation(
    base,
    'custom_matcha1',
    { price: 65, outOfStock: true },
    '2026-12-07T00:00:00.000Z',
  );
  assert.equal(updated.nextCustom.custom_matcha1.price, 65);
  assert.equal(updated.nextCustom.custom_matcha1.outOfStock, true);

  const cleared = applyCustomMenuOverrideMutation(
    updated.nextCustom,
    'custom_matcha1',
    { outOfStock: false },
    '2026-12-07T00:01:00.000Z',
  );
  assert.equal(cleared.nextCustom.custom_matcha1.outOfStock, undefined);

  assert.throws(
    () => applyCustomMenuOverrideMutation(base, 'custom_matcha1', {}, '2026-12-07T00:00:00.000Z'),
    /No override changes provided/,
  );
  assert.throws(
    () => applyCustomMenuOverrideMutation(base, 'custom_matcha1', { price: 0 }, '2026-12-07T00:00:00.000Z'),
    /whole peso amount/,
  );
});

test('loadMenuConfig reads the slim menuPublic projection first and never the full doc when it exists', async () => {
  const { loadMenuConfig, invalidateMenuConfigCache } = require('../lib/menu/overrides');
  const reads = [];
  const db = {
    collection: () => ({
      doc: (id) => ({
        get: async () => {
          reads.push(id);
          if (id === 'menuPublic') {
            return {
              exists: true,
              data: () => ({
                items: { e6: { price: 123 } },
                customItems: { custom_x1234: { name: 'Special', price: 55, sectionId: 'drinks', hasImage: true, outOfStock: true } },
              }),
            };
          }
          throw new Error('full doc must not be read when the slim projection exists');
        },
      }),
    }),
  };
  const config = await loadMenuConfig(db, 1_000);
  assert.deepEqual(reads, ['menuPublic']);
  assert.equal(config.items.e6.price, 123);
  assert.equal(config.customItems.custom_x1234.price, 55);
  assert.equal(config.customItems.custom_x1234.outOfStock, true);
  assert.equal('imageDataUrl' in config.customItems.custom_x1234, false, 'photo bytes never reach server pricing');
  invalidateMenuConfigCache(db);
});

test('loadMenuConfig falls back to the full doc only when the slim projection is missing (rollout window)', async () => {
  const { loadMenuConfig, invalidateMenuConfigCache } = require('../lib/menu/overrides');
  const reads = [];
  const db = {
    collection: () => ({
      doc: (id) => ({
        get: async () => {
          reads.push(id);
          if (id === 'menuPublic') return { exists: false, data: () => undefined };
          return { exists: true, data: () => ({ items: { e6: { price: 222 } }, customItems: {} }) };
        },
        // create-if-absent self-seed (F8): present so the stub stays faithful.
        create: async () => {},
      }),
    }),
  };
  const config = await loadMenuConfig(db, 1_000);
  assert.deepEqual(reads, ['menuPublic', 'menuOverrides']);
  assert.equal(config.items.e6.price, 222);
  invalidateMenuConfigCache(db);
});

test('loadMenuConfig self-seeds menuPublic from the full doc when the slim projection is missing (F8)', async () => {
  const { loadMenuConfig, invalidateMenuConfigCache } = require('../lib/menu/overrides');
  const created = [];
  const db = {
    collection: () => ({
      doc: (id) => ({
        get: async () => {
          if (id === 'menuPublic') return { exists: false, data: () => undefined };
          return {
            exists: true,
            data: () => ({
              items: { e6: { price: 222 } },
              customItems: { custom_x1234: { name: 'Special', price: 55, sectionId: 'drinks', imageDataUrl: 'data:image/webp;base64,AAAA' } },
            }),
          };
        },
        create: async (body) => { created.push(body); },
      }),
    }),
  };
  const config = await loadMenuConfig(db, 1_000);
  assert.equal(created.length, 1, 'missing slim doc must be seeded once from the full doc');
  assert.equal(created[0].items.e6.price, 222);
  assert.equal(created[0].customItems.custom_x1234.hasImage, true);
  assert.equal('imageDataUrl' in created[0].customItems.custom_x1234, false, 'seeded projection stays slim (no photo bytes)');
  assert.equal(config.items.e6.price, 222);
  invalidateMenuConfigCache(db);
});

test('loadMenuConfig tolerates a racing menuPublic create (already-exists) without failing pricing (F8)', async () => {
  const { loadMenuConfig, invalidateMenuConfigCache } = require('../lib/menu/overrides');
  const alreadyExists = new Error('ALREADY_EXISTS: Document already exists');
  alreadyExists.code = 6;
  const db = {
    collection: () => ({
      doc: (id) => ({
        get: async () => {
          if (id === 'menuPublic') return { exists: false, data: () => undefined };
          return { exists: true, data: () => ({ items: { e6: { price: 333 } }, customItems: {} }) };
        },
        create: async () => { throw alreadyExists; },
      }),
    }),
  };
  const config = await loadMenuConfig(db, 1_000);
  assert.equal(config.items.e6.price, 333, 'a lost seed race must not fail the pricing read');
  invalidateMenuConfigCache(db);
});

test('loadMenuConfig does not cache a fetch invalidated mid-flight by a staff mutation', async () => {
  const { loadMenuConfig, invalidateMenuConfigCache } = require('../lib/menu/overrides');
  let releaseFirst;
  let calls = 0;
  const firstFetchGate = new Promise((resolve) => { releaseFirst = resolve; });
  const snap = (price) => ({ exists: true, data: () => ({ items: { e6: { price } }, customItems: {} }) });
  const db = {
    collection: () => ({
      doc: () => ({
        get: async () => {
          const n = ++calls;
          if (n === 1) await firstFetchGate;
          return n === 1 ? snap(111) : snap(222);
        },
      }),
    }),
  };

  const inflight = loadMenuConfig(db, 1_000);
  // Staff mutation lands while the first fetch is still reading.
  invalidateMenuConfigCache(db);
  const fresh = await loadMenuConfig(db, 1_000);
  assert.equal(fresh.items.e6.price, 222);

  releaseFirst();
  const stale = await inflight;
  assert.equal(stale.items.e6.price, 111, 'the pre-mutation caller still gets its snapshot');

  // But its late write must not have overwritten the fresh cache entry.
  const after = await loadMenuConfig(db, 1_000);
  assert.equal(after.items.e6.price, 222, 'stale in-flight fetch must not re-cache over the invalidation');
  assert.equal(calls, 2);
});

test('menu mutations never write the staff UID into the public config docs (F6)', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  const store = new Map();
  store.set('config/menuOverrides', { items: {}, customItems: {}, updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'staff_legacy' });

  const docRef = (col, id) => ({
    id,
    async get() {
      const data = store.get(`${col}/${id}`);
      return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
    },
  });
  const fakeDb = {
    collection(name) {
      return { doc: (id) => docRef(name, id) };
    },
    async runTransaction(fn) {
      const writes = new Map();
      const result = await fn({
        get: async (ref) => ref.get(),
        set: (ref, payload, opts) => { writes.set(ref.id, { payload, opts }); },
        delete: (ref) => { writes.delete(ref.id); },
      });
      for (const [id, { payload, opts }] of writes) {
        const key = [...store.keys()].find((k) => k.endsWith(`/${id}`)) || `config/${id}`;
        const prev = opts?.merge ? (store.get(key) || {}) : {};
        store.set(key, { ...prev, ...payload });
      }
      return result;
    },
  };
  firestoreMod.getFirestore = () => fakeDb;
  const asStaff = { auth: { uid: 'staff_admin', token: { role: 'admin' } } };
  try {
    await updateMenuOverride.run({ ...asStaff, data: { itemId: 'e6', outOfStock: true } });
    assert.equal('updatedBy' in (store.get('config/menuOverrides') || {}), false, 'full doc must not carry updatedBy');
    assert.equal('updatedBy' in (store.get('config/menuPublic') || {}), false, 'public doc must not carry updatedBy');

    await saveCustomMenuItem.run({ ...asStaff, data: { name: 'Test Special', price: 120, sectionId: 'drinks' } });
    assert.equal('updatedBy' in (store.get('config/menuOverrides') || {}), false);
    assert.equal('updatedBy' in (store.get('config/menuPublic') || {}), false);

    const customId = Object.keys(store.get('config/menuOverrides').customItems)[0];
    await deleteCustomMenuItem.run({ ...asStaff, data: { itemId: customId } });
    assert.equal('updatedBy' in (store.get('config/menuOverrides') || {}), false);
    assert.equal('updatedBy' in (store.get('config/menuPublic') || {}), false);
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});
