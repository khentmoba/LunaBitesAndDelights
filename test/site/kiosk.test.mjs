import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// cart.ts keeps its lines in sessionStorage and announces changes on window.
const store = new Map();
globalThis.sessionStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.window = new EventTarget();

const localStore = new Map();
globalThis.localStorage = {
  getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
  setItem: (k, v) => localStore.set(k, String(v)),
  removeItem: (k) => localStore.delete(k),
};

const { resolvePicks, displayPrice, hasFromPrice } = await import('../../app/src/kiosk/preselect.ts');
const { cart, peso } = await import('../../app/src/kiosk/cart.ts');
const order = await import('../../app/src/kiosk/order.ts');
const { isPaymentUrl, isStaleCheckoutOrderError } = await import('../../app/src/kiosk/payment-host.ts');
const { LOCATION_UNAVAILABLE_MESSAGE, LOCATION_UNAVAILABLE_SEARCH_MESSAGE, createMapMoveGuard } = await import('../../app/src/kiosk/geo.ts');
const { validReceipt, validPending, normalizeDraft, load: loadHandoff, save: saveHandoff, storageWorks, RECEIPT: RECEIPT_KEY, PENDING: PENDING_KEY, DRAFT: DRAFT_KEY, DURABLE_TTL_MS } = await import('../../app/src/kiosk/handoff.ts');
const fees = await import('../../app/src/kiosk/fees.ts');

test('R1: storageWorks detects blocked sessionStorage', () => {
  assert.equal(storageWorks(), true, 'working storage probes true');
  assert.equal(store.has('luna.probe'), false, 'probe cleans up after itself');

  const working = globalThis.sessionStorage;
  try {
    globalThis.sessionStorage = {
      getItem: () => null,
      setItem: () => { throw new Error('blocked'); },
      removeItem: () => {},
    };
    assert.equal(storageWorks(), false, 'throwing storage probes false');
  } finally {
    globalThis.sessionStorage = working;
  }
});

test('receipt/pending hand-offs durably persist in localStorage with a 2h expiry (F9)', () => {
  localStore.clear();
  const receipt = {
    orderNumber: 'LU-1', customerName: 'Ana', customerAddress: '', customerPhone: '0917',
    items: [{ name: 'Wrap', price: 60, quantity: 1 }], total: 60, timeStr: 'now',
    orderType: 'Pickup', isWalkIn: false,
  };
  saveHandoff(RECEIPT_KEY, receipt);
  assert.equal(store.has(RECEIPT_KEY), false, 'receipt must not sit in sessionStorage (dies with the tab)');
  assert.deepEqual(loadHandoff(RECEIPT_KEY), receipt, 'receipt round-trips through localStorage');
  assert.equal(validReceipt(loadHandoff(RECEIPT_KEY)), true);

  saveHandoff(PENDING_KEY, { orderDocId: 'abc123', orderId: 'LU-1', amount: 60, items: receipt.items, customerName: 'Ana', customerPhone: '0917', receipt });
  assert.deepEqual(loadHandoff(PENDING_KEY)?.orderId, 'LU-1');

  // The checkout draft stays session-scoped: a shared kiosk must not leak the
  // next customer's form across tabs/restarts.
  saveHandoff(DRAFT_KEY, { name: 'Ana', phone: '0917' });
  assert.equal(localStore.has(DRAFT_KEY), false, 'draft must not land in localStorage');
  assert.equal(loadHandoff(DRAFT_KEY)?.name, 'Ana');

  // Expiry: an envelope older than the TTL reads as absent and is swept.
  localStore.set(RECEIPT_KEY, JSON.stringify({ at: Date.now() - DURABLE_TTL_MS - 1, value: receipt }));
  assert.equal(loadHandoff(RECEIPT_KEY), null, 'stale receipt expires');
  assert.equal(localStore.has(RECEIPT_KEY), false, 'expired receipt is removed');

  // Future timestamps (clock set back / hand-edited storage) must expire the
  // same way: a negative age never trips the TTL test, so the entry would
  // otherwise outlive its 2h intent until wall-clock catches up.
  localStore.set(RECEIPT_KEY, JSON.stringify({ at: Date.now() + 10 * 365 * 24 * 60 * 60 * 1000, value: receipt }));
  assert.equal(loadHandoff(RECEIPT_KEY), null, 'far-future receipt expires');
  assert.equal(localStore.has(RECEIPT_KEY), false, 'far-future receipt is removed');
  // A small clock skew is still tolerated.
  localStore.set(RECEIPT_KEY, JSON.stringify({ at: Date.now() + 60_000, value: receipt }));
  assert.deepEqual(loadHandoff(RECEIPT_KEY), receipt, 'small future clock skew still reads');

  // Legacy sessionStorage copy (pre-durability rollout) carries no `at`
  // envelope, so no age can be proven: it is dropped on read instead of
  // resurfacing indefinitely on a shared tablet (audit R-6). Clear the
  // durable copy first so load() reaches the legacy branch.
  localStore.delete(RECEIPT_KEY);
  sessionStorage.setItem(RECEIPT_KEY, JSON.stringify(receipt));
  assert.equal(loadHandoff(RECEIPT_KEY), null, 'legacy session copy without an age envelope is dropped');
  assert.equal(store.has(RECEIPT_KEY), false, 'legacy copy is removed on read');

  // Clearing removes both stores (ORDER AGAIN / resetKiosk path).
  saveHandoff(RECEIPT_KEY, null);
  assert.equal(localStore.has(RECEIPT_KEY), false);
  assert.equal(store.has(RECEIPT_KEY), false);
  localStore.clear();
  store.clear();
});

test('cart read() keeps built-in lines (catalog ids stripped, not rejected) across reload', async () => {
  // D6 regression: cart producers stamp built-in lines with catalog ids
  // (`s1`, …) that never match the server custom-id shape. read() must
  // normalize (strip the id) instead of dropping the line, or the kiosk
  // loses most of the cart on menu→cart navigation.
  const fresh = await import(`../../app/src/kiosk/cart.ts?d6=${Date.now()}`);
  fresh.cart.clear();
  fresh.cart.add({
    id: 's1', menuItemId: 's1', name: 'Shawarma Wrap', emoji: '🌯', imageUrl: '',
    variant: 'Solo', price: 60, quantity: 1,
  });
  fresh.cart.add({
    id: 'c1', menuItemId: 'custom_abcd1234', name: 'Custom Meal', emoji: '', imageUrl: '',
    variant: '', price: 100, quantity: 1,
  });
  // Fresh module reads from sessionStorage like a new page (memory reset).
  const reloaded = await import(`../../app/src/kiosk/cart.ts?d6b=${Date.now()}`);
  const lines = reloaded.cart.items();
  assert.equal(lines.length, 2, 'both lines survive the storage round-trip');
  const builtin = lines.find((l) => l.name === 'Shawarma Wrap');
  assert.ok(builtin, 'built-in line kept');
  assert.equal(builtin.menuItemId, undefined, 'non-custom catalog id stripped, line kept');
  const custom = lines.find((l) => l.name === 'Custom Meal');
  assert.equal(custom.menuItemId, 'custom_abcd1234', 'well-shaped custom id preserved');
  // D8: re-adding the same built-in after a reload must merge into the
  // existing line, not duplicate it — merge identity uses the normalized
  // (stripped) id on both sides.
  reloaded.cart.add({
    id: 's1', menuItemId: 's1', name: 'Shawarma Wrap', emoji: '🌯', imageUrl: '',
    variant: 'Solo', price: 60, quantity: 2,
  });
  const after = reloaded.cart.items();
  const wraps = after.filter((l) => l.name === 'Shawarma Wrap');
  assert.equal(wraps.length, 1, 'built-in line merged, not duplicated');
  assert.equal(wraps[0].quantity, 3);
  assert.equal(wraps[0].menuItemId, undefined, 'stored line carries no catalog id');
  reloaded.cart.clear();
  fresh.cart.clear();
});

test('haversine stays finite for identical and antipodal-jitter coordinates', () => {
  assert.equal(order.haversine(9.020509, 125.517591, 9.020509, 125.517591), 0);
  // Without clamping `a` to [0, 1], this near-antipodal pair yields a > 1 and NaN.
  const jitter = order.haversine(57.83067566547953, 65.17280422360261, -57.83067557561815, 245.17280407305347);
  assert.ok(Number.isFinite(jitter) && jitter > 20000);
});

test('F3: GCash classifies every server stale-order refusal as a bounce, never RETRY', () => {
  // Each server refusal below is verbatim from functions/src/payments/
  // create_checkout.ts (invalid-argument pricing + failed-precondition
  // state). The page must bounce to checkout for all of them; anything
  // retryable stays on the error screen.
  for (const msg of [
    'Invalid variant for S3 – Shawarma Rice',
    'invalid variant for Milo Craze (Oreo)',
    'Unknown item: Ghost',
    'Price mismatch for S3 – Shawarma Rice (Solo)',
    'Menu prices changed. Please review your order total and try again.',
    'Persisted order total mismatch',
    'Order payment session has expired',
    'Order is cancelled',
    'Order is already completed',
    'GCash payment is not available yet. Please pay with cash.',
    'Checkout session is only available for GCash orders',
    'Invalid items',
    'Invalid quantity',
    'Order not found',
  ]) {
    assert.equal(isStaleCheckoutOrderError(msg), true, `stale refusal bounces: ${msg}`);
  }
  // Already-paid must NOT bounce-and-clear: the callable succeeds with
  // alreadyPaid so the receipt path runs; if it ever surfaced as an error
  // the page must not discard a paid order's pending state.
  assert.equal(isStaleCheckoutOrderError('Order is already paid'), false);
  // Transient/network failures stay retryable.
  assert.equal(isStaleCheckoutOrderError('Network request failed'), false);
  assert.equal(isStaleCheckoutOrderError(''), false);
});

test('normalizeDraft repairs corrupt checkout drafts instead of wedging the map or checkout', () => {
  assert.equal(normalizeDraft(null), null);
  assert.equal(normalizeDraft('junk'), null);
  assert.equal(normalizeDraft(42), null);

  const good = normalizeDraft({
    name: 'Ana Reyes', phone: '09171234567', address: 'Purok 5, Brgy. X',
    orderType: 'Delivery', paymentMethod: 'Cash',
    lat: 9.02, lng: 125.51, pinned: true, distance: 2.5,
    pendingDocId: 'ord_1', pendingNumber: 'LU-1',
  });
  assert.deepEqual(good, {
    name: 'Ana Reyes', phone: '09171234567', address: 'Purok 5, Brgy. X',
    orderType: 'Delivery', paymentMethod: 'Cash',
    lat: 9.02, lng: 125.51, pinned: true, distance: 2.5,
    pendingDocId: 'ord_1', pendingNumber: 'LU-1',
  });

  // The reported wedge: string coordinates with a pin flag.
  const stringCoords = normalizeDraft({ lat: '9.02', lng: '125.51', pinned: true, address: 'Somewhere' });
  assert.equal(stringCoords.pinned, false, 'string coordinates lose the pin');
  assert.equal(Number.isFinite(stringCoords.lat), true);
  assert.equal(Number.isFinite(stringCoords.lng), true);

  // Out-of-range coordinates, bad enums and non-string fields fall back.
  const corrupt = normalizeDraft({
    name: 42, phone: null, address: { nope: true },
    orderType: 'Banana', paymentMethod: 'Barter',
    lat: 999, lng: -999, pinned: true, distance: -5,
    pendingDocId: 123, pendingNumber: '',
  });
  assert.deepEqual(corrupt, {
    name: '', phone: '', address: '',
    orderType: 'Pickup', paymentMethod: 'Cash',
    lat: 9.020509, lng: 125.517591, pinned: false, distance: 0,
    pendingDocId: null, pendingNumber: null,
  }, 'invalid coordinates fall back to the store, not (0,0)');

  // GCash stays dormant until deliberately enabled: a stored GCash draft
  // with no in-flight payment (saved before the tile was disabled, or
  // hand-edited) must NOT restore as GCash, or checkout reaches a live
  // PayMongo session through the disabled tile (B2). A confirmed in-flight
  // payment keeps GCash so the idempotency key stays attached.
  assert.equal(normalizeDraft({ paymentMethod: 'GCash' }).paymentMethod, 'Cash');
  assert.equal(normalizeDraft({ paymentMethod: 'GCash', gcashCancelled: true }).paymentMethod, 'GCash');
  assert.equal(normalizeDraft({ paymentMethod: 'GCash', pendingDocId: 'ord_1' }).paymentMethod, 'GCash');
  assert.equal(normalizeDraft({ paymentMethod: 'GCash', pendingDocId: '' }).paymentMethod, 'Cash');
  // The guard must use the validated pending id: a raw truthy value that
  // `pending()` rejects (numeric, oversize, whitespace-only) must NOT keep
  // GCash — otherwise the draft normalizes to GCash with no pending order
  // and submits through the disabled tile (D1).
  assert.equal(normalizeDraft({ paymentMethod: 'GCash', pendingDocId: 12345 }).paymentMethod, 'Cash');
  assert.equal(normalizeDraft({ paymentMethod: 'GCash', pendingDocId: 'x'.repeat(200) }).paymentMethod, 'Cash');
  assert.equal(normalizeDraft({ paymentMethod: 'GCash', pendingDocId: '   ' }).paymentMethod, 'Cash');
  assert.equal(normalizeDraft({ paymentMethod: 'GCash', pendingDocId: 12345 }).pendingDocId, null);

  // Fees are normalized, optionals preserved only when well-formed.
  const withFees = normalizeDraft({
    fees: [{ label: 'Delivery fee', amount: 50 }, { label: '', amount: 0 }, 'junk'],
    pendingCart: '0123456789abcdef', idempotencyKey: 'AbC_123-'.repeat(4), gcashCancelled: true,
  });
  assert.deepEqual(withFees.fees, [{ label: 'Delivery fee', amount: 50 }]);
  assert.equal(withFees.pendingCart, '0123456789abcdef');
  // A server-shape key (16-64 chars) is preserved; shorter/garbage keys are
  // dropped (audit F3) so a corrupt draft cannot wedge checkout forever.
  assert.equal(withFees.idempotencyKey, 'AbC_123-'.repeat(4));
  assert.equal(withFees.gcashCancelled, true);
});

test('cart fingerprint survives storage and distinguishes large carts (audit F1)', async () => {
  const { cartFingerprint, CART_FINGERPRINT_LENGTH, orderItems } = await import('../../app/src/kiosk/order.ts');
  const { normalizeDraft: nd } = await import('../../app/src/kiosk/handoff.ts');
  const longLine = (i) => ({
    id: `id-${i}`, name: `Special sisig rice meal extra egg and drinks bundle ${i}`,
    variant: 'Large with extra rice', price: 129, quantity: 2, menuItemId: `custom_item_number_${String(i).padStart(2, '0')}_abcdef`,
  });
  const items50 = Array.from({ length: 50 }, (_, i) => longLine(i + 1));
  const fees = [{ label: 'Delivery fee', amount: 40 }, { label: 'Lunch box', amount: 10 }];
  const key = cartFingerprint(orderItems(items50), fees);

  // The whole point: the stored pendingCart must equal the recomputed key after
  // a reload on even the largest legal cart. The raw-JSON key this replaced
  // overflowed the 4,096 slice and minted a fresh idempotency key -> duplicate.
  assert.equal(key.length, CART_FINGERPRINT_LENGTH);
  assert.match(key, /^[0-9a-f]{16}$/);
  assert.equal(nd({ pendingCart: key })?.pendingCart, key);
  assert.equal(cartFingerprint(orderItems(items50), fees), key, 'stable across recomputation');

  // Any priced change (quantity, price, fee) must change the fingerprint.
  const bumpedQty = items50.map((l, i) => (i === 49 ? { ...l, quantity: 7 } : l));
  assert.notEqual(cartFingerprint(orderItems(bumpedQty), fees), key);
  const bumpedPrice = items50.map((l, i) => (i === 0 ? { ...l, price: 130 } : l));
  assert.notEqual(cartFingerprint(orderItems(bumpedPrice), fees), key);
  assert.notEqual(cartFingerprint(orderItems(items50), []), key);

  // Legacy raw-JSON pendingCart values are not fingerprints: dropped, not kept
  // truncated (a truncated prefix could collide two different large carts).
  const legacy = JSON.stringify({ items: orderItems(items50), fees });
  assert.equal(legacy.length > CART_FINGERPRINT_LENGTH, true);
  assert.equal(nd({ pendingCart: legacy })?.pendingCart, undefined);
  assert.equal(nd({ pendingCart: 'cart-key' })?.pendingCart, undefined);
});

test('submitCheckoutOrder reuses the idempotency key for a large-cart retry after reload (audit F1)', async () => {
  const { submitCheckoutOrder } = await import('../../app/src/kiosk/checkout-submit.ts');
  const { cartFingerprint, orderItems } = await import('../../app/src/kiosk/order.ts');
  const { menuItems } = await import('../../app/src/data/menu.ts');
  const sample = [...menuItems.values()][0];
  const bigItems = Array.from({ length: 50 }, (_, i) => ({
    id: `big-${i}`, name: `Special sisig rice meal extra egg and drinks bundle ${i + 1}`,
    variant: 'Large with extra rice', price: sample.price, quantity: 2,
  }));
  const fingerprint = cartFingerprint(orderItems(bigItems), []);
  let seenKey;
  const outcome = await submitCheckoutOrder(
    {
      items: bigItems, orderType: 'Pickup', paymentMethod: 'Cash',
      rawName: 'Ana Reyes', rawPhone: '09171234567', rawAddress: '',
      lat: null, lng: null, distance: 0, isStaff: false, fees: [], total: sample.price * 100,
      cartKey: fingerprint, pendingDocId: null, pendingNumber: null,
      pendingCart: fingerprint, idempotencyKey: 'idem-large-cart-retry',
      catalogItems: [...menuItems.values()],
    },
    {
      generateIdempotencyKey: () => { throw new Error('must not mint a fresh key'); },
      submitOrder: async (_order, key) => { seenKey = key; return { docId: 'ord_big', orderId: 'LU-BIG', totalAmount: sample.price * 100 }; },
    },
  );
  assert.equal(seenKey, 'idem-large-cart-retry', 'retry reuses the stored key instead of minting a new one');
  assert.equal(outcome.kind, 'placed');
});

test('runtime error tripwire persists a bounded PII-free trail to localStorage (REL-2)', async () => {
  // Uses the module-level localStorage stub above (shared with the other
  // handoff tests), so the trail lands next to the keys they assert on.
  localStore.delete('luna.lastRuntimeError');
  const target = new EventTarget();
  const prevWindow = globalThis.window;
  const prevLocation = globalThis.location;
  globalThis.window = target;
  // N2: non-empty search so the pathname-only assertion below actually
  // pins D4 — with search '' reverting storedPage() to where() would pass.
  globalThis.location = { pathname: '/staff/', search: '?token=secret-leak-probe' };
  const errors = [];
  const prevError = console.error;
  console.error = (...args) => errors.push(args);
  const { installRuntimeErrorLog, readStoredRuntimeErrors } = await import(`../../app/src/kiosk/runtime-errors.ts?rel2=${Date.now()}`);
  try {
    installRuntimeErrorLog();
    const rej = new Event('unhandledrejection');
    rej.reason = new Error('wedged-boot');
    target.dispatchEvent(rej);
    const err = new Event('error');
    err.message = 'chunk load failed';
    err.filename = 'app.js';
    err.lineno = 7;
    target.dispatchEvent(err);
  } finally {
    console.error = prevError;
    globalThis.window = prevWindow;
    globalThis.location = prevLocation;
  }
  // Console behavior is unchanged (the F9 test below pins it).
  assert.equal(errors.length, 2);
  const trail = readStoredRuntimeErrors();
  assert.equal(trail.length, 2);
  assert.equal(trail[0].kind, 'error', 'newest entry first');
  assert.equal(trail[0].message, 'chunk load failed');
  assert.equal(trail[0].source, 'app.js:7');
  // D4/N2: the persisted page is pathname-only — the query string (which
  // could one day carry a token) never lands in localStorage.
  assert.equal(trail[0].page, '/staff/');
  assert.ok(!JSON.stringify(trail).includes('secret-leak-probe'), 'query string must not be persisted');
  assert.equal(trail[1].kind, 'rejection');
  assert.match(trail[1].message, /wedged-boot/);
});

test('runtime error tripwire logs unhandled rejections and errors with page context (audit F9)', async () => {
  const { installRuntimeErrorLog } = await import('../../app/src/kiosk/runtime-errors.ts');
  const prevWindow = globalThis.window;
  const prevLocation = globalThis.location;
  const target = new EventTarget();
  globalThis.window = target;
  globalThis.location = { pathname: '/kiosk/checkout/', search: '?x=1' };
  const errors = [];
  const prevError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    installRuntimeErrorLog();
    const rej = new Event('unhandledrejection');
    rej.reason = new Error('boom-rejection');
    target.dispatchEvent(rej);
    const err = new Event('error');
    err.message = 'boom-error';
    err.filename = 'app.js';
    err.lineno = 42;
    target.dispatchEvent(err);
  } finally {
    console.error = prevError;
    globalThis.window = prevWindow;
    globalThis.location = prevLocation;
  }
  assert.equal(errors.length, 2);
  assert.match(String(errors[0][0]), /unhandled rejection on \/kiosk\/checkout\/\?x=1/);
  assert.equal(errors[0][1].message, 'boom-rejection');
  assert.match(String(errors[1][0]), /runtime error on \/kiosk\/checkout\/\?x=1/);
  assert.equal(errors[1][1], 'boom-error');
  assert.equal(errors[1][2], 'app.js:42');
});

test('receipt handoff rejects corrupt shapes so the page never blanks out', () => {
  const good = {
    orderNumber: 'LU-1', customerName: 'Ana', customerAddress: 'Purok 5', customerPhone: '09171234567',
    timeStr: '2026-11-24 10:00', total: 99, orderType: 'Delivery', isWalkIn: false, telegramSent: true,
    items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 99, quantity: 1 }],
  };
  assert.equal(validReceipt(good), true);
  assert.equal(validReceipt({ ...good, orderType: 'Others' }), true);
  // New receipts carry no telegram flag (the server never reported one);
  // legacy stored receipts that do are still accepted, corrupt ones are not.
  assert.equal(validReceipt({ ...good, telegramSent: undefined }), true);
  assert.equal(validReceipt({ ...good, telegramSent: 'yes' }), false);
  for (const bad of [
    null, {}, { ...good, items: null }, { ...good, items: [{}] },
    { ...good, total: '99' }, { ...good, orderType: 'Bogus' },
    { ...good, items: [{ name: 'x', price: Number.NaN, quantity: 1 }] },
  ]) {
    assert.equal(validReceipt(bad), false, JSON.stringify(bad));
  }
  const receiptSrc = readFileSync(new URL('../../app/src/pages/kiosk/receipt.astro', import.meta.url), 'utf8');
  assert.match(receiptSrc, /'Your order has been recorded!'/);
  assert.doesNotMatch(receiptSrc, /telegramSent/, 'receipt must not warn from a Telegram signal the server never sends');
  assert.match(receiptSrc, /if \(delivery\) rows\.push\(\['ADDRESS'/);
});

test('cart.subscribe returns an unsubscribe that removes both listeners', () => {
  let calls = 0;
  const unsubscribe = cart.subscribe(() => { calls++; });
  assert.equal(calls, 1);
  const storageEvent = new Event('storage');
  storageEvent.key = 'luna.cart';
  window.dispatchEvent(storageEvent);
  assert.equal(calls, 2);
  unsubscribe();
  window.dispatchEvent(storageEvent);
  assert.equal(calls, 2, 'storage listener must be gone after unsubscribe');
});

test('a fee is a name and whole pesos, and the rules say why not otherwise', () => {
  assert.equal(fees.feeRejection('Lunch box', 20, []), null);
  assert.equal(fees.feeRejection('', 20, []), 'Give this fee a name.');
  assert.equal(fees.feeRejection('   ', 20, []), 'Give this fee a name.');
  assert.match(fees.feeRejection('x'.repeat(41), 20, []), /under 40 characters/);
  assert.equal(fees.feeRejection('Lunch box', null, []), 'Enter a whole peso amount.');
  assert.match(fees.feeRejection('Lunch box', 20_001, []), /at most ₱20,000/);
  assert.match(fees.feeRejection('Lunch box', 20, new Array(8).fill({ label: 'x', amount: 1 })), /8 fees at most/);
  assert.match(fees.feeRejection('Lunch box', 20, [{ label: 'Delivery fee', amount: 49_990 }]), /Fees can total ₱50,000 at most/);
});

test('fee amounts are read from whatever the staff typed', () => {
  assert.equal(fees.parseFeeAmount('50'), 50);
  assert.equal(fees.parseFeeAmount('₱50'), 50);
  assert.equal(fees.parseFeeAmount(' 50 '), 50);
  // '.00' is how a whole amount gets typed; a real fraction is refused, never rounded or glued on.
  assert.equal(fees.parseFeeAmount('50.00'), 50);
  assert.equal(fees.parseFeeAmount('50,00'), 50);
  // A three-digit group is a thousands separator, not a fraction.
  assert.equal(fees.parseFeeAmount('1,000'), 1000);
  assert.equal(fees.parseFeeAmount('10,000'), 10000);
  assert.equal(fees.parseFeeAmount('2,500'), 2500);
  assert.equal(fees.sanitizeFeeAmountInput('1,000'), '1,000');
  assert.equal(fees.sanitizeFeeAmountInput('10,000'), '10,000');
  assert.equal(fees.parseFeeAmount('5.50'), null);
  assert.equal(fees.parseFeeAmount('5.5'), null);
  assert.equal(fees.parseFeeAmount('0'), null);
  assert.equal(fees.parseFeeAmount(''), null);
  assert.equal(fees.parseFeeAmount('abc'), null);
});

test('the amount field keeps a typed decimal out of the whole part', () => {
  assert.equal(fees.sanitizeFeeAmountInput('50'), '50');
  assert.equal(fees.sanitizeFeeAmountInput('50.00'), '50.00');
  assert.equal(fees.sanitizeFeeAmountInput('₱50'), '50');
  assert.equal(fees.sanitizeFeeAmountInput('12a34'), '1234');
  assert.equal(fees.sanitizeFeeAmountInput('50.0.0'), '50.00');
  assert.equal(fees.sanitizeFeeAmountInput('123456.789'), '12345.78');
});

test('a fee list is trimmed, capped and never half-parsed', () => {
  assert.deepEqual(fees.normalizeFeeList([{ label: ' Lunch   box ', amount: 20 }]), [{ label: 'Lunch box', amount: 20 }]);
  assert.deepEqual(fees.normalizeFeeList(undefined), []);
  assert.deepEqual(fees.normalizeFeeList([{ label: 'Box', amount: 0 }, { label: '', amount: 5 }, null]), []);
  assert.equal(fees.normalizeFeeList(new Array(20).fill({ label: 'Box', amount: 5 })).length, 8);
  assert.equal(fees.feesTotal([{ label: 'A', amount: 20 }, { label: 'B', amount: 5 }]), 25);
  assert.equal(fees.sameFeeList([{ label: 'A', amount: 20 }], [{ label: 'A', amount: 20 }]), true);
  assert.equal(fees.sameFeeList([{ label: 'A', amount: 20 }], [{ label: 'A', amount: 21 }]), false);
  assert.equal(fees.sameFeeList([{ label: 'A', amount: 20 }], []), false);
});

test('a receipt may carry fees, and a malformed one is still rejected', () => {
  const good = {
    orderNumber: 'LU-1', customerName: 'Walk-in Customer', customerAddress: 'Walk-In', customerPhone: 'N/A',
    timeStr: '2026-11-24 10:00', total: 119, orderType: 'Walk-In', isWalkIn: true, telegramSent: true,
    items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 99, quantity: 1 }],
    fees: [{ label: 'Lunch box', amount: 20 }],
  };
  assert.equal(validReceipt(good), true);
  assert.equal(validReceipt({ ...good, fees: undefined }), true);
  assert.equal(validReceipt({ ...good, fees: [{ label: '', amount: 20 }] }), false);
  assert.equal(validReceipt({ ...good, fees: [{ label: 'Lunch box', amount: 0 }] }), false);
});

test('staff-only fees stay behind one guarded reader in the checkout', () => {
  const src = readFileSync(new URL('../../app/src/pages/kiosk/checkout.astro', import.meta.url), 'utf8');
  // A POS draft left on the tablet must not survive into a shopper's total when
  // no staff session ever resolves, so every read goes through this one guard.
  assert.match(src, /const effectiveFees = \(\): OrderFee\[\] => \(isStaff \? normalizeFeeList\(draft\.fees\) : \[\]\);/);
  const unguarded = src
    .split('\n')
    .filter((line) => line.includes('draft.fees'))
    .filter((line) => !line.includes('draft.fees ='))
    .filter((line) => !line.includes('isStaff ? normalizeFeeList(draft.fees) : []'));
  assert.deepEqual(unguarded, [], 'read draft.fees through effectiveFees()');
});

test('geocode keeps a deadline on browsers without AbortSignal.any/timeout', () => {  const src = readFileSync(new URL('../../app/src/kiosk/geo.ts', import.meta.url), 'utf8');
  assert.match(src, /typeof AbortSignal\.timeout === 'function'/);
  assert.match(src, /setTimeout\(\(\) => controller\.abort\(\), timeoutMs\)/);
  assert.doesNotMatch(src, /signal \?\? timeout/);
});

test('the GCash handoff rejects a stale or hand-edited pending order', () => {
  const receipt = {
    orderNumber: 'LU-1', customerName: 'Ana', customerAddress: 'Purok 5', customerPhone: '09171234567',
    timeStr: '2026-11-24 10:00', total: 99, orderType: 'Pickup', isWalkIn: false, telegramSent: true,
    items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 99, quantity: 1 }],
  };
  const good = {
    orderDocId: 'aB3dE9fG', orderId: 'LU-261124-100000-A7K', amount: 99,
    items: [{ name: 'Shawarma Wrap', price: 99, quantity: 1 }],
    customerName: 'Ana', customerPhone: '09171234567', receipt,
  };
  assert.equal(validPending(good), true);
  for (const bad of [
    null, {}, { ...good, orderDocId: '' }, { ...good, orderDocId: 'not a doc id' },
    { ...good, orderDocId: 42 }, { ...good, amount: '99' }, { ...good, amount: 0 },
    { ...good, items: null }, { ...good, receipt: null }, { ...good, orderId: '' },
    { ...good, items: [] }, { ...good, items: [{ name: 'x' }] },
    { ...good, items: [{ name: 'Shawarma Wrap', price: '99', quantity: 1 }] },
  ]) {
    assert.equal(validPending(bad), false, JSON.stringify(bad));
  }
  const page = readFileSync(new URL('../../app/src/pages/kiosk/gcash.astro', import.meta.url), 'utf8');
  assert.match(page, /if \(!validPending\(pending\)\) \{[\s\S]*?save\(PENDING, null\);[\s\S]*?location\.replace\('\/kiosk\/checkout\/'\);/);
  assert.match(
    page,
    /verifyCheckoutPayment',\s*\{[\s\S]*?orderDocId:\s*p\.orderDocId,\s*orderId:\s*p\.orderId,\s*\.\.\.\(proofToken\(p\) \? \{ statusToken: proofToken\(p\) \} : \{\}\),\s*checkoutSessionId:\s*sessionId,\s*\},\s*150\)/,
    'anonymous payment verification must send the order proof returned by placeOrder (status token when present, P2-3) with a 150s deadline above the 120s server timeout',
  );
  // Pre-upgrade handoffs carry the token only in the receipt (top-level
  // field is new) — the page must fall back to it (review D1).
  assert.match(
    page,
    /p\.statusToken \?\? p\.receipt\.statusToken/,
    'pre-upgrade pending handoffs must fall back to the receipt status token',
  );
  assert.match(
    page,
    /createCheckoutSession',\s*\{[\s\S]*?customerPhone:\s*p\.customerPhone,?\s*\},\s*150\)/,
    'checkout creation must outlive the 120s server timeout for the sequential stored-session re-check + POST',
  );
});

test('Nominatim lookups keep at least a second between requests', async () => {
  const spacing = await import('../../app/src/kiosk/lookup-spacing.ts');
  spacing.resetLookupSpacing();
  assert.equal(spacing.claimLookupSlot(1_000), 0, 'first lookup goes straight out');
  assert.equal(spacing.claimLookupSlot(1_000), spacing.MIN_LOOKUP_GAP_MS, 'a second one waits a full gap');
  // Waiting never advances the schedule: only an actual send claims a slot, so
  // a shopper adjusting the pin cannot push every later lookup further back.
  for (const now of [1_200, 1_400, 1_600, 1_800]) {
    assert.equal(spacing.claimLookupSlot(now), 2_000 - now, `waiting at ${now} leaves the slot alone`);
  }
  assert.equal(spacing.claimLookupSlot(9_000), 0, 'idle time restores the slot');
  spacing.resetLookupSpacing();
  assert.equal(spacing.claimLookupSlot(), 0);

  const geo = readFileSync(new URL('../../app/src/kiosk/geo.ts', import.meta.url), 'utf8');
  assert.match(geo, /import \{ waitForLookupSlot \} from '\.\/lookup-spacing(?:\.ts)?'/);
  assert.equal((geo.match(/await waitForLookupSlot\(signal\)/g) ?? []).length, 2, 'both lookups are spaced');
});

test('an abandoned lookup never holds or extends a Nominatim slot', async () => {
  const spacing = await import('../../app/src/kiosk/lookup-spacing.ts');
  spacing.resetLookupSpacing();
  assert.equal(spacing.claimLookupSlot(), 0, 'hold the slot so the next caller has to wait');

  const controller = new AbortController();
  const waiting = spacing.waitForLookupSlot(controller.signal);
  controller.abort();
  assert.equal(await waiting, false, 'the abandoned waiter is told not to send');

  const remaining = spacing.claimLookupSlot();
  assert.ok(remaining <= spacing.MIN_LOOKUP_GAP_MS, `an abandoned wait leaves the schedule alone (got ${remaining}ms)`);
});

test('geo lookups cache with a TTL and true-LRU eviction', async () => {
  const geo = await import('../../app/src/kiosk/geo.ts');
  const spacing = await import('../../app/src/kiosk/lookup-spacing.ts');
  const realNow = Date.now;
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return {
      ok: true,
      json: async () => ({
        display_name: '123 Test St, Quezon City',
        address: { road: 'Test St', suburb: '', city: 'Quezon City', state: 'Metro Manila' },
      }),
    };
  };
  // Resetting the Nominatim slot before every lookup keeps waitForLookupSlot
  // instant; the Date.now override below drives cache expiry deterministically.
  const lookup = async (lat, lng) => {
    spacing.resetLookupSpacing();
    return geo.reverseGeocode(lat, lng);
  };
  try {
    let now = 1_700_000_000_000;
    Date.now = () => now;
    await lookup(14.6, 121.0);
    assert.equal(calls, 1, 'first lookup fetches');
    await lookup(14.6, 121.0);
    assert.equal(calls, 1, 'second lookup inside the TTL hits the cache');
    now += geo.GEO_CACHE_TTL_MS + 1;
    await lookup(14.6, 121.0);
    assert.equal(calls, 2, 'an expired entry refetches instead of serving stale forever');

    // True LRU: touching an entry mid-fill protects it from eviction, while
    // the untouched oldest entry is evicted at the cap.
    now = 1_700_000_100_000;
    Date.now = () => now;
    for (let i = 0; i < 50; i += 1) await lookup(10 + i / 1000, 120);
    const beforeTouch = calls;
    await lookup(14.6, 121.0);
    assert.equal(calls, beforeTouch, 're-touching the entry mid-fill is a cache hit');
    for (let i = 50; i < 100; i += 1) await lookup(10 + i / 1000, 120);
    const afterFill = calls;
    await lookup(14.6, 121.0);
    assert.equal(calls, afterFill, 'the re-touched entry survives the fill (true LRU)');
    await lookup(10, 120);
    assert.ok(calls > afterFill, 'the untouched oldest entry was evicted');
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
    spacing.resetLookupSpacing();
  }
});

test('M2: Google geocoder fallback resolves an address only on Nominatim unavailable', async () => {
  const geo = await import('../../app/src/kiosk/geo.ts');

  // The map page must consult Google only for the unavailable outcome, never
  // override a genuine no-results answer.
  const mapSrc = readFileSync(new URL('../../app/src/pages/kiosk/map.astro', import.meta.url), 'utf8');
  assert.match(mapSrc, /if \(a\.status === 'unavailable' && googleGeocoder\)/, 'map page falls back to Google only on unavailable');
  assert.match(mapSrc, /new maps\.Geocoder\(\)/, 'the page creates a Google Geocoder once Maps loads');

  const okGeocoder = {
    geocode: async () => ({
      results: [{
        formatted_address: '123 Rizal St, Magallanes, Agusan del Norte',
        address_components: [
          { long_name: 'Rizal St', types: ['route'] },
          { long_name: 'Magallanes', types: ['locality'] },
          { long_name: 'Agusan del Norte', types: ['administrative_area_level_1'] },
        ],
      }],
    }),
  };
  const resolved = await geo.reverseGeocodeGoogle(okGeocoder, 9.02, 125.51);
  assert.equal(resolved.status, 'ok');
  assert.equal(resolved.full, '123 Rizal St, Magallanes, Agusan del Norte');
  assert.match(resolved.short, /Rizal St/);

  const empty = await geo.reverseGeocodeGoogle({ geocode: async () => ({ results: [] }) }, 9.03, 125.52);
  assert.equal(empty.status, 'no-results', 'an empty Google response is no-results, never a fabricated address');

  const failed = await geo.reverseGeocodeGoogle({ geocode: async () => { throw new Error('quota'); } }, 9.04, 125.53);
  assert.equal(failed.status, 'unavailable', 'a throwing geocoder reads unavailable so retry paths still apply');
});

test('GCash checkout failure offers retry without discarding the pending order', () => {
  const src = readFileSync(new URL('../../app/src/pages/kiosk/gcash.astro', import.meta.url), 'utf8');
  assert.match(src, /data-retry[\s\S]*?RETRY CHECKOUT/);
  assert.match(src, /\$\('\[data-retry\]'\)\.addEventListener\('click', \(\) => void start\(pending\)\)/);
});

test('GCash kill-switch refusal bounces to checkout instead of looping on RETRY CHECKOUT', () => {
  const src = readFileSync(new URL('../../app/src/pages/kiosk/gcash.astro', import.meta.url), 'utf8');
  // The server's kill-switch refusal must classify as a stale order (the same
  // branch that clears pending and navigates to checkout); otherwise RETRY
  // re-calls createCheckoutSession and re-fails forever. The classifier lives
  // in payment-host.ts (unit-tested above); the page wires it into the bounce.
  assert.match(src, /const isStaleOrder = isStaleCheckoutOrderError\(message\);/);
  assert.match(src, /if \(isStaleOrder\) \{[\s\S]*?save\(PENDING, null\);[\s\S]*?location\.replace\('\/kiosk\/checkout\/'\);/);
});

test('opening the map preserves typed delivery addresses until the shopper pins a location', () => {
  const src = readFileSync(new URL('../../app/src/pages/kiosk/map.astro', import.meta.url), 'utf8');
  assert.match(src, /if \(draft\?\.pinned \|\| draft\?\.address\?\.trim\(\)\) return;/);
  assert.match(src, /map\.addListener\('dragstart',/);
  assert.match(src, /if \(!moveGuard\.onCenterChanged\(\)\) return;/);
  assert.match(src, /const shouldGeocode = moveGuard\.onIdle\(\);/);
  assert.match(src, /!draft\?\.pinned && !userInteracted/);
  assert.match(src, /const resolved = await fetchAddress\(lat, lng\);\s*if \(!resolved\)/);
  // The initial auto-locate must not reverse-geocode the store's default
  // lat/lng when geolocation is denied — that presents the kiosk's own
  // street as the shopper's address. fetchAddress runs only inside if (pos).
  const autoLocate = src.slice(src.indexOf('void (async () => {'));
  assert.match(autoLocate, /if \(pos\) \{[\s\S]*?await fetchAddress\(lat, lng\);/, 'auto-locate geocodes only a real position');
  assert.doesNotMatch(autoLocate, /\}\s*await fetchAddress\(lat, lng\);/, 'auto-locate must not fall through to geocoding the store defaults');

  const guard = createMapMoveGuard();
  guard.beginProgrammaticMove();
  assert.equal(guard.onCenterChanged(), false, 'programmatic center_changed must not unlock confirm');
  assert.equal(guard.onIdle(), false, 'programmatic idle clears guard without geocoding');
  assert.equal(guard.onCenterChanged(), true, 'user center_changed after settle counts as interaction');
  assert.equal(guard.onIdle(), true, 'user idle triggers reverse geocode');

  guard.beginProgrammaticMove();
  assert.equal(guard.onDragStart(), true, 'early user drag cancels programmatic guard immediately');
  assert.equal(guard.onCenterChanged(), true);
  assert.equal(guard.onIdle(), true);
});

test('rejectionFor enforces MAX_PHONE_LENGTH for staff POS orders', () => {
  assert.equal(order.rejectionFor('Walk-in Customer', 1, '09171234567'), null);
  assert.equal(order.rejectionFor('Walk-in Customer', 1, 'x'.repeat(order.MAX_PHONE_LENGTH)), null);
  assert.match(
    order.rejectionFor('Walk-in Customer', 1, 'x'.repeat(order.MAX_PHONE_LENGTH + 1)) ?? '',
    /Phone number is too long/,
  );
});

test('a rejected Google Maps key shows our notice instead of the map error overlay', () => {
  const src = readFileSync(new URL('../../app/src/pages/kiosk/map.astro', import.meta.url), 'utf8');
  assert.match(src, /gm_authFailure/);
  assert.match(src, /\.catch\(degrade\)/);
  assert.match(src, /if \(!mapsKey\) \{\s*\/\/ No tiles at all[\s\S]*?degrade\(\);/, 'a missing key takes the same degraded path as a rejected one');
  assert.match(src, /function degrade\(\) \{\s*mapEl\.innerHTML = '';/);
});

test('locate-me explains a denied location instead of failing silently', () => {
  const src = readFileSync(new URL('../../app/src/pages/kiosk/map.astro', import.meta.url), 'utf8');
  assert.equal(LOCATION_UNAVAILABLE_MESSAGE, 'Location unavailable. Drag the map to set your pin.');
  assert.equal(LOCATION_UNAVAILABLE_SEARCH_MESSAGE, 'Location unavailable. Search your street to set your pin.');
  assert.match(src, /if \(!pos\) \{[\s\S]*?snack\(degraded \? LOCATION_UNAVAILABLE_SEARCH_MESSAGE : LOCATION_UNAVAILABLE_MESSAGE,/, 'the copy names a control the page can offer');
  assert.match(src, /import \{ LOCATION_UNAVAILABLE_MESSAGE, LOCATION_UNAVAILABLE_SEARCH_MESSAGE, currentPosition,/, 'the map uses the shared copy');
  assert.match(src, /bottom: `calc\(\$\{offset\}px \+ env\(safe-area-inset-bottom\)\)`/, 'the snack clears the page bottom card');
});

test('GCash cancellation clears the pending handoff, not just the draft flag', () => {
  const src = readFileSync(new URL('../../app/src/pages/kiosk/gcash.astro', import.meta.url), 'utf8');
  // Structural pin only: the client cancel wiring has no behavior harness
  // (the Astro script runs no module), so the verify-first flow is pinned
  // structurally — functions/test/payment_reconciliation.test.js covers
  // only the server callable/helpers, not this page's branches.
  assert.match(src, /async function cancelAfterVerify\(p: PendingPayment\)[\s\S]*?verifyCheckoutPayment/);
  assert.match(src, /function proceedToCancel\(\)[\s\S]*?save\(PENDING, null\)/);
  assert.match(src, /querySelectorAll\('\[data-cancel\]'\)\.forEach\(\(b\) => b\.addEventListener\('click', \(\) => void cancelAfterVerify\(pending\)\)\)/);
});

test('GCash leave-without-paying escape clears only the handoff and never converts to Cash (audit B-3)', () => {
  const src = readFileSync(new URL('../../app/src/pages/kiosk/gcash.astro', import.meta.url), 'utf8');
  // The trapped case: verify refuses with permission-denied (PAID order whose
  // handoff lost its status token) — Cancel/Back stay blocked (correctly,
  // converting a possibly-paid order to Cash would duplicate settled money),
  // so the page needs an escape that clears PENDING only and keeps the
  // draft + idempotency anchors untouched.
  assert.match(src, /data-leave/, 'a leave button exists');
  const leave = src.slice(src.indexOf('function leaveWithoutPaying'), src.indexOf('function leaveWithoutPaying') + 700);
  assert.match(leave, /save\(PENDING, null\)/, 'leave clears the GCash handoff so the page cannot re-open the abandoned session');
  assert.match(leave, /popTo\('\/'\)/, 'leave returns to the storefront');
  assert.doesNotMatch(leave, /gcashCancelled/, 'leave must NOT flag a cancellation (that is what converts GCash→Cash on checkout restore)');
  assert.doesNotMatch(leave, /save\(DRAFT/, 'leave keeps the checkout draft + idempotency anchors exactly as-is');
  // Wiring: only [data-leave] triggers it — never the [data-cancel] sweep, so
  // setVerifying/paymentReview can never disable the escape.
  assert.match(src, /querySelectorAll\('\[data-leave\]'\)\.forEach\(\(b\) => b\.addEventListener\('click', leaveWithoutPaying\)\)/);
  const verifySweep = src.slice(src.indexOf('document.querySelectorAll<HTMLButtonElement>(\'[data-cancel]\')'), src.indexOf('document.querySelectorAll<HTMLButtonElement>(\'[data-cancel]\')') + 300);
  assert.doesNotMatch(verifySweep, /data-leave/, 'the verifying disable sweep must not include the escape');
  // The button shows on every state a trapped shopper can land in: ready
  // (the permission-denied verify refusal keeps them there — D1), error,
  // and review — inside the page rather than above it.
  assert.match(src, /data-ready[\s\S]*?data-leave/, 'ready state carries the escape (the trapped shopper stays on ready)');
  assert.match(src, /data-error[\s\S]*?data-leave/, 'error state carries the escape');
  assert.match(src, /data-review[\s\S]*?data-leave/, 'review state carries the escape');
});

test('GCash paid-but-unattached keeps the pending handoff instead of bouncing to checkout', () => {
  const src = readFileSync(new URL('../../app/src/pages/kiosk/gcash.astro', import.meta.url), 'utf8');
  // Structural pin only: the behavior (distinct paidAmountMismatch outcome,
  // no second order) is proven by the compiled reconcilePaidCheckoutSession
  // test in functions/test/payment_reconciliation.test.js.
  assert.match(src, /if \(data\.paidAmountMismatch === true\) \{[\s\S]*?show\('review'\)/);
  assert.doesNotMatch(
    src.slice(src.indexOf("if (data.paidAmountMismatch === true)"), src.indexOf('const parsed = parseCheckoutSessionResponse')),
    /save\(PENDING, null\)/,
    'the paidAmountMismatch branch must never discard the pending handoff',
  );
  assert.match(src, /data-review[\s\S]*?Payment received/);
});

/// These cases were ported from the Flutter kiosk's tests (removed in the
/// cutover), so the rules customers relied on stay the same.

test('storefront picks resolve as the Flutter kiosk resolved them', () => {
  const r = resolvePicks(['s1#Solo', 's8#Barkada (3–5 pax)', 'b1', 'f4', 'f4', '@drinks', 'nope', 'header_coolers', 's1#Made up']);
  assert.deepEqual(r.ready.map((c) => `${c.name}|${c.variant}|${c.price}`), [
    'Shawarma Wrap|Solo|60',
    'Nachos & Fries Overload|Barkada (3–5 pax)|150',
    'Burger Patty||55',
  ]);
  assert.deepEqual(r.needsChoice.map((m) => m.id), ['f4', 's1']);
  assert.equal(r.sectionId, 'drinks');
  assert.equal(r.sectionPick, true);
  assert.equal(resolvePicks(['b1']).sectionPick, false);
  assert.equal(resolvePicks(Array.from({ length: 100 }, () => 'b1')).ready.length, 80, 'at most 80 picks are read');
});

test('a card shows its cheapest variant', () => {
  assert.equal(displayPrice({ price: 99, variants: [{ label: 'a', price: 70 }, { label: 'b', price: 60 }] }), 60);
  assert.equal(displayPrice({ price: 55, variants: [] }), 55);
  assert.equal(displayPrice({ price: null, variants: [{ label: 'a', price: 0 }] }), 0);
});

test('"From" only when a priced variant undercuts the base (or there is no base price)', () => {
  // Priced variant below base: legitimate "From" (e.g. s1 Solo ₱60 vs B1T1 ₱99,
  // no base price at all).
  assert.equal(hasFromPrice({ price: null, variants: [{ label: 'Solo', price: 60 }, { label: 'Buy 1 Take 1', price: 99 }] }), true);
  assert.equal(hasFromPrice({ price: 99, variants: [{ label: 'a', price: 70 }, { label: 'b', price: 60 }] }), true);
  // All variants free (flavours): displayed price is exact — no "From".
  assert.equal(hasFromPrice({ price: 50, variants: [{ label: 'Cheese', price: 0 }, { label: 'Sour Cream', price: 0 }] }), false);
  assert.equal(hasFromPrice({ price: 99, variants: [] }), false);
  assert.equal(hasFromPrice({ price: null, variants: [{ label: 'a', price: 0 }] }), false);
});

test('the cart merges same name and variant, and counts and totals lines', () => {
  cart.clear();
  const line = { id: 'a', name: 'Shawarma Wrap', emoji: '', imageUrl: '', variant: 'Solo', price: 60, quantity: 1 };
  cart.add(line);
  cart.add({ ...line, id: 'b', quantity: 2 });
  cart.add({ ...line, id: 'c', variant: 'Duo', price: 110 });
  assert.equal(cart.items().length, 2);
  assert.equal(cart.totalCount(), 4);
  assert.equal(cart.totalPrice(), 60 * 3 + 110);
  cart.decrement('c');
  assert.equal(cart.items().length, 1, 'decrementing the last one removes the line');
  cart.increment('a');
  assert.equal(cart.totalCount(), 4);
  assert.deepEqual(JSON.parse(sessionStorage.getItem('luna.cart')).map((i) => i.quantity), [4], 'the cart persists for the next page');
  cart.remove('a');
  assert.equal(cart.totalCount(), 0);
});

test('the cart merges a renamed custom item by menuItemId + variant, not by name', () => {
  cart.clear();
  const first = { id: 'a', menuItemId: 'custom_flan2026', name: 'Leche Flan', emoji: '', imageUrl: '', variant: '', price: 50, quantity: 1 };
  cart.add(first);
  // Staff renamed the custom item between the two adds: same id + variant,
  // new name. Name-keyed merging would mint a second line the shopper is
  // charged twice for; the id-keyed merge keeps one line and adopts the
  // live name/price.
  cart.add({ ...first, id: 'b', name: 'Creamy Leche Flan', price: 55, quantity: 2 });
  assert.equal(cart.items().length, 1, 'renamed custom line merges into one');
  assert.equal(cart.items()[0].name, 'Creamy Leche Flan', 'merged line adopts the live name');
  assert.equal(cart.items()[0].price, 55, 'merged line adopts the latest price');
  assert.equal(cart.totalCount(), 3);
  assert.equal(cart.totalPrice(), 55 * 3);
  // A different variant of the same custom item stays a separate line.
  cart.add({ ...first, id: 'c', name: 'Creamy Leche Flan', variant: 'Large', price: 80, quantity: 1 });
  assert.equal(cart.items().length, 2, 'different variant does not merge');
  cart.clear();
});

test('peso formats whole pesos with en-PH thousands grouping', () => {
  assert.equal(peso(60), '₱60');
  assert.equal(peso(1000), '₱1,000');
  assert.equal(peso(1000000), '₱1,000,000');
  assert.equal(peso(1234567.9), '₱1,234,567', 'fractional inputs truncate to whole pesos');
});

test('new orders carry only the statuses firestore.rules allows', () => {
  assert.deepEqual(order.statusesFor(false, 'Cash'), { status: 'Pending', paymentStatus: 'NOT PAID', entryType: 'Kiosk' });
  assert.deepEqual(order.statusesFor(false, 'GCash'), { status: 'Pending', paymentStatus: 'AWAITING_PAYMENT', entryType: 'Kiosk' });
  // Only POS-only types are prepaid; a staff session must not mark a customer
  // Pickup/Delivery order PAID.
  assert.deepEqual(order.statusesFor(true, 'Cash', 'Walk-In'), { status: 'Pending', paymentStatus: 'PAID', entryType: 'Staff' });
  assert.deepEqual(order.statusesFor(true, 'GCash', 'Others'), { status: 'Pending', paymentStatus: 'PAID', entryType: 'Staff' });
  assert.deepEqual(order.statusesFor(true, 'GCash', 'Pickup'), { status: 'Pending', paymentStatus: 'AWAITING_PAYMENT', entryType: 'Staff' });
  assert.deepEqual(order.statusesFor(true, 'Cash', 'Delivery'), { status: 'Pending', paymentStatus: 'NOT PAID', entryType: 'Staff' });
  assert.match(order.rejectionFor('', 1), /enter a name/);
  assert.match(order.rejectionFor('x'.repeat(101), 1), /too long/);
  assert.match(order.rejectionFor('Ana', 51), /up to 50/);
  assert.equal(order.rejectionFor('x'.repeat(100), 50), null);
});

test('names and PH mobile numbers validate as the Flutter kiosk did', () => {
  assert.equal(order.validateName('  '), 'Name is required');
  assert.equal(order.validateName('x'.repeat(101)), 'Name too long');
  assert.equal(order.validateName('Ana Reyes'), null);
  for (const ok of ['09171234567', '0917 123 4567', '0917-123-4567', '+639171234567', '639171234567']) assert.equal(order.validatePhone(ok), null, ok);
  assert.equal(order.validatePhone(''), 'Phone is required');
  assert.equal(order.validatePhone('0917123456'), 'Missing 1 digit (11 digits: 09XX XXX XXXX)');
  assert.equal(order.validatePhone('091712345'), 'Missing 2 digits (11 digits: 09XX XXX XXXX)');
  assert.equal(order.validatePhone('091712345678'), '1 digit too many (11 digits: 09XX XXX XXXX)');
  assert.equal(order.validatePhone('0817123456'), 'PH mobile numbers start with 09 (e.g. 0917 123 4567)');
  assert.equal(order.validatePhone('+6309171234567'), 'Drop the 0 after +63 (e.g. +63 917 123 4567)');
  assert.equal(order.validatePhone('+63917123456'), 'Missing 1 digit (+63 9XX XXX XXXX)');
  assert.equal(order.validatePhone('9171234567'), 'Start with 09 or +639 (e.g. 0917 123 4567)');
  assert.equal(order.validatePhone('0917abc4567'), 'Use digits only (e.g. 0917 123 4567)');
  assert.deepEqual(order.inspectPhone('0917 123 456'), {
    status: 'invalid',
    digits: 10,
    expected: 11,
    error: 'Missing 1 digit (11 digits: 09XX XXX XXXX)',
  });
  assert.deepEqual(order.inspectPhone('0917 123 4567'), {
    status: 'valid',
    digits: 11,
    expected: 11,
    error: null,
  });
  assert.deepEqual(order.inspectPhone('+63 917 123 4567'), {
    status: 'valid',
    digits: 12,
    expected: 12,
    error: null,
  });
});

test('order numbers and date labels use Philippine time', () => {
  const at = new Date('2026-11-15T17:04:05Z'); // 01:04:05 on the 16th in Manila
  assert.equal(order.phtDateLabel(at), '2026-11-16');
  assert.equal(order.orderNumberFor(at, ''), 'LU-261116-010405');
  assert.match(order.orderNumberFor(at), /^LU-261116-010405-[A-Z0-9]{3}$/);
  assert.equal(order.phtDateLabel(new Date('2026-12-31T15:59:59Z')), '2026-12-31');
});

test('delivery distance is measured from the nearer kitchen', () => {
  assert.equal(order.deliveryDistance(order.STORE.lat, order.STORE.lng), 0);
  assert.equal(order.deliveryDistance(order.BASE2.lat, order.BASE2.lng), 0);
  const between = order.haversine(order.STORE.lat, order.STORE.lng, order.BASE2.lat, order.BASE2.lng);
  assert.ok(between > 11 && between < 12, `kitchens are ${between} km apart`);
  assert.ok(Math.abs(order.deliveryDistance(9.03, 125.52) - order.haversine(order.STORE.lat, order.STORE.lng, 9.03, 125.52)) < 1e-9);
});

test('placeOrder only writes through the server callable and fails closed when it is unavailable', async () => {
  const { registerHooks } = await import('node:module');
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './firebase') return { url: 'stub://order-callable-firebase', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://order-callable-firebase') {
        return {
          format: 'module',
          source: `export const callFn = async () => {
  throw Object.assign(new Error('callable not deployed'), { code: 'functions/not-found' });
};
`,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const { placeOrder } = await import(`../../app/src/kiosk/order.ts?fail-closed=${Date.now()}`);
    const o = {
      orderId: 'LU-261116-010405', items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 2 }], totalAmount: 120,
      timestamp: new Date(), dateLabel: '2026-11-16', type: 'Delivery', entryType: 'Kiosk', customerName: 'Ana', customerPhone: '09171234567',
      customerAddress: 'Purok 5', lat: 9.02, lng: 125.51, deliveryFee: 0, totalDistance: 0.4, paymentMethod: 'Cash', paymentStatus: 'NOT PAID', status: 'Pending',
    };
    // A missing/unreachable callable must surface as a save error. Before SEC-01
    // was closed in the client, this fell through to a direct Firestore write of
    // client-supplied prices.
    const result = await placeOrder(o, 'abcdef0123456789abcdef0123456789');
    assert.equal(result.docId, null);
    assert.equal('telegramSent' in result, false);
    assert.equal(result.errorCode, 'not-found');
  } finally {
    hooks.deregister();
  }
});

test('placeOrder gives the callable a 150s deadline above the 120s server timeout', () => {
  const src = readFileSync(new URL('../../app/src/kiosk/order.ts', import.meta.url), 'utf8');
  assert.match(src, /\},\s*150\);/, 'placeOrder callFn passes a 150s timeout');
});

test('the kiosk order module has no direct Firestore write path', () => {
  const src = readFileSync(new URL('../../app/src/kiosk/order.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /firebase\/firestore/, 'the kiosk order module must not import a Firestore SDK');
  assert.doesNotMatch(src, /setDoc|addDoc|updateDoc|doc\(fs\.collection/, 'no client-side order document write');
  assert.doesNotMatch(src, /sendOrderNotification/, 'the kitchen alert is emitted by onOrderWritten, not the client');
  const firebaseSrc = readFileSync(new URL('../../app/src/kiosk/firebase.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(firebaseSrc, /firestore\/lite/, 'the unused lite SDK getter must stay gone');
});

test('GCash only opens https PayMongo-family checkout links', () => {
  assert.equal(isPaymentUrl('https://checkout.paymongo.com/cs_123'), true);
  assert.equal(isPaymentUrl('https://paymongo.com/x'), true);
  assert.equal(isPaymentUrl('https://pay.maya.ph/x'), true);
  assert.equal(isPaymentUrl('http://checkout.paymongo.com/cs_123'), false);
  assert.equal(isPaymentUrl('https://paymongo.com.evil.example/x'), false);
  assert.equal(isPaymentUrl('https://evilpaymongo.com/x'), false);
  assert.equal(isPaymentUrl('javascript:alert(1)'), false);
  assert.equal(isPaymentUrl('not a url'), false);
});

test('hasStoredStaffUser settles cleanly on blocked or aborted IndexedDB and detects staff users', async () => {
  const { hasStoredStaffUser } = await import('../../app/src/kiosk/staff-hint.ts');
  const prevIdb = globalThis.indexedDB;
  try {
    globalThis.indexedDB = {
      open() {
        const req = {};
        queueMicrotask(() => req.onblocked?.());
        return req;
      },
    };
    assert.equal(await hasStoredStaffUser(), false);

    let closed = false;
    globalThis.indexedDB = {
      open() {
        const req = {};
        queueMicrotask(() => {
          req.result = {
            objectStoreNames: { contains: () => true },
            close() { closed = true; },
            transaction() {
              const tx = {
                objectStore: () => ({ getAll: () => ({}) }),
              };
              queueMicrotask(() => tx.onabort?.());
              return tx;
            },
          };
          req.onsuccess?.();
        });
        return req;
      },
    };
    assert.equal(await hasStoredStaffUser(), false);
    assert.equal(closed, true);

    globalThis.indexedDB = {
      open() {
        const req = {};
        queueMicrotask(() => {
          req.result = {
            objectStoreNames: { contains: () => true },
            close() {},
            transaction() {
              return {
                objectStore: () => ({
                  getAll() {
                    const all = {};
                    queueMicrotask(() => {
                      all.result = [{ fbase_key: 'firebase:authUser:key', value: { uid: 'staff_admin' } }];
                      all.onsuccess?.();
                    });
                    return all;
                  },
                }),
              };
            },
          };
          req.onsuccess?.();
        });
        return req;
      },
    };
    assert.equal(await hasStoredStaffUser(), true);

    // A request that never fires any callback (wedged IndexedDB) must still
    // settle within the bounded deadline instead of hanging callers forever.
    globalThis.indexedDB = {
      open() {
        return {};
      },
    };
    const raced = await Promise.race([
      hasStoredStaffUser().then((v) => ({ settled: true, v })),
      new Promise((resolve) => setTimeout(() => resolve({ settled: false }), 3000)),
    ]);
    assert.deepEqual(raced, { settled: true, v: false });
  } finally {
    globalThis.indexedDB = prevIdb;
  }
});

test('combineSignal cleans up fallback timeout and caller abort listener when settled', async () => {
  const { combineSignal } = await import('../../app/src/kiosk/geo.ts');
  const origAny = AbortSignal.any;
  try {
    AbortSignal.any = undefined;
    const caller = new AbortController();
    const { signal, cleanup } = combineSignal(caller.signal, 25);
    cleanup();
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(signal.aborted, false, 'cleanup must cancel the fallback timeout');
    caller.abort();
    assert.equal(signal.aborted, false, 'cleanup must detach the caller abort listener');
  } finally {
    AbortSignal.any = origAny;
  }
});

test('newIdempotencyKey falls back to crypto.getRandomValues when randomUUID is unavailable', async () => {
  const { newIdempotencyKey } = await import('../../app/src/kiosk/order.ts');
  const origRandomUUID = crypto.randomUUID;
  try {
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true, writable: true });
    const key = newIdempotencyKey();
    assert.match(key, /^[0-9a-f]{32}$/);
  } finally {
    Object.defineProperty(crypto, 'randomUUID', { value: origRandomUUID, configurable: true, writable: true });
  }
});

test('newIdempotencyKey fails closed when no CSPRNG exists (keys double as checkout access proofs)', async () => {
  const { newIdempotencyKey } = await import('../../app/src/kiosk/order.ts');
  const origUUID = crypto.randomUUID;
  const origGRV = crypto.getRandomValues;
  try {
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true, writable: true });
    Object.defineProperty(crypto, 'getRandomValues', { value: undefined, configurable: true, writable: true });
    assert.throws(
      () => newIdempotencyKey(),
      /Secure random generation is unavailable/,
      'a predictable Math.random() key would let third parties mint checkout sessions against another order',
    );
  } finally {
    Object.defineProperty(crypto, 'randomUUID', { value: origUUID, configurable: true, writable: true });
    Object.defineProperty(crypto, 'getRandomValues', { value: origGRV, configurable: true, writable: true });
  }
});

test('submitCheckoutOrder returns a retry when idempotency key generation fails closed', async () => {
  const { submitCheckoutOrder } = await import('../../app/src/kiosk/checkout-submit.ts');
  const { menuItems } = await import('../../app/src/data/menu.ts');
  const sampleItem = [...menuItems.values()][0];
  let submitted = 0;
  const outcome = await submitCheckoutOrder(
    {
      items: [{ id: sampleItem.id, menuItemId: sampleItem.id, name: sampleItem.name, variant: '', price: sampleItem.price, quantity: 1 }],
      orderType: 'Pickup',
      paymentMethod: 'Cash',
      rawName: 'Ana Reyes',
      rawPhone: '09171234567',
      rawAddress: '',
      lat: null,
      lng: null,
      distance: 0,
      isStaff: false,
      fees: [],
      total: sampleItem.price,
      cartKey: 'k1',
      pendingDocId: null,
      pendingNumber: null,
      pendingCart: null,
      idempotencyKey: null,
      catalogItems: [...menuItems.values()],
    },
    {
      generateIdempotencyKey: () => { throw new Error('Secure random generation is unavailable.'); },
      submitOrder: async () => { submitted++; return { docId: 'should-not-place' }; },
    },
  );
  assert.equal(outcome.kind, 'retry');
  assert.equal(outcome.clearPending, false);
  assert.equal(outcome.message, 'We could not save your order. Please check the connection and try again.');
  assert.equal(submitted, 0, 'must not place an order without a CSPRNG idempotency key');
});

test('fitLabels does not shrink text to 0px or NaNpx when parent width is zero or padding is NaN', async () => {
  const { JSDOM } = await import('jsdom');
  const { fitLabels } = await import('../../app/src/kiosk/fit.ts');
  const dom = new JSDOM('<!doctype html><html><body><div id="wrap"><span data-fit style="font-size:20px">HELLO</span></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  try {
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    const wrap = dom.window.document.getElementById('wrap');
    const span = wrap.querySelector('[data-fit]');
    Object.defineProperty(wrap, 'clientWidth', { value: 0, configurable: true });
    span.getBoundingClientRect = () => ({ width: 120, height: 20, top: 0, left: 0, right: 120, bottom: 20 });
    fitLabels(dom.window.document);
    assert.equal(span.style.fontSize, '');

    Object.defineProperty(wrap, 'clientWidth', { value: 100, configurable: true });
    globalThis.getComputedStyle = () => ({ paddingLeft: 'auto', paddingRight: 'auto', fontSize: '20px', letterSpacing: 'normal' });
    fitLabels(dom.window.document);
    assert.equal(span.style.fontSize, '');
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.getComputedStyle = prevGetComputedStyle;
    dom.window.close();
  }
});

test('verifyPaymentErrorMessage maps failed, expired, and pending payment statuses', async () => {
  const { verifyPaymentErrorMessage } = await import('../../app/src/kiosk/order.ts');
  assert.match(verifyPaymentErrorMessage('PAYMENT_FAILED'), /declined or failed/i);
  assert.match(verifyPaymentErrorMessage('PAYMENT_EXPIRED'), /expired/i);
  assert.match(verifyPaymentErrorMessage('AWAITING_PAYMENT'), /not cleared yet/i);
  assert.match(verifyPaymentErrorMessage(undefined), /not cleared yet/i);
});

test('watchInactivity clears timers and closes idle dialog on pagehide and re-arms on persisted pageshow', async () => {
  const { JSDOM } = await import('jsdom');
  const { watchInactivity } = await import('../../app/src/kiosk/inactivity.ts');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/kiosk/menu' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevClearInterval = globalThis.clearInterval;

  const timeouts = new Map();
  const intervals = new Map();
  let nextId = 1;
  dom.window.setTimeout = (fn) => {
    const id = nextId++;
    timeouts.set(id, fn);
    return id;
  };
  dom.window.setInterval = (fn) => {
    const id = nextId++;
    intervals.set(id, fn);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    if (timeouts.has(id)) {
      timeouts.delete(id);
      return;
    }
    prevClearTimeout(id);
  };
  globalThis.clearInterval = (id) => {
    if (intervals.has(id)) {
      intervals.delete(id);
      return;
    }
    prevClearInterval(id);
  };

  // JSDOM does not implement HTMLDialogElement.showModal/close natively.
  const origCreate = dom.window.document.createElement.bind(dom.window.document);
  dom.window.document.createElement = (tag, opts) => {
    const el = origCreate(tag, opts);
    if (tag.toLowerCase() === 'dialog') {
      el.open = false;
      el.showModal = () => { el.open = true; };
      el.close = () => { el.open = false; };
    }
    return el;
  };

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    watchInactivity(1000);
    assert.equal(timeouts.size, 1, 'initial idle timer should be armed');
    // Fire idle timeout to open the warning dialog and start countdown interval.
    const [warnFn] = [...timeouts.values()];
    timeouts.clear();
    warnFn();
    const dialog = dom.window.document.querySelector('dialog.idle');
    assert.equal(dialog.open, true, 'idle dialog should open on timeout');
    assert.equal(intervals.size, 1, 'countdown interval should be running');

    // Navigating away into bfcache must clear timers and close the dialog.
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    assert.equal(dialog.open, false, 'pagehide must close open idle dialog');
    assert.equal(timeouts.size, 0, 'pagehide must clear idle timeout');
    assert.equal(intervals.size, 0, 'pagehide must clear countdown interval');

    // Restoring from bfcache must re-arm a fresh idle timer.
    const ps = new dom.window.Event('pageshow');
    Object.defineProperty(ps, 'persisted', { value: true });
    dom.window.dispatchEvent(ps);
    assert.equal(timeouts.size, 1, 'persisted pageshow must re-arm idle timer');
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.clearInterval = prevClearInterval;
    dom.window.close();
  }
});

test('watchInactivity: activity before a modal-busy retry cancels the retry (2026-12-12 audit)', async () => {
  const { JSDOM } = await import('jsdom');
  const { watchInactivity } = await import('../../app/src/kiosk/inactivity.ts');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/kiosk/menu' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevClearInterval = globalThis.clearInterval;
  const prevDateNow = Date.now;

  const timeouts = new Map();
  const intervals = new Map();
  let nextId = 1;
  dom.window.setTimeout = (fn) => {
    const id = nextId++;
    timeouts.set(id, fn);
    return id;
  };
  dom.window.setInterval = (fn) => {
    const id = nextId++;
    intervals.set(id, fn);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    if (timeouts.delete(id)) return;
    prevClearTimeout(id);
  };
  globalThis.clearInterval = (id) => {
    if (intervals.delete(id)) return;
    prevClearInterval(id);
  };
  // Controllable clock: arm()'s 1s throttle compares Date.now() deltas.
  let fakeNow = 1_900_000_000_000;
  Date.now = () => fakeNow;

  let modalBusy = true;
  const origCreate = dom.window.document.createElement.bind(dom.window.document);
  dom.window.document.createElement = (tag, opts) => {
    const el = origCreate(tag, opts);
    if (tag.toLowerCase() === 'dialog') {
      el.open = false;
      el.showModal = () => {
        if (modalBusy) throw new Error('InvalidStateError: another dialog is open');
        el.open = true;
      };
      el.close = () => { el.open = false; };
    }
    return el;
  };

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    watchInactivity(60_000);
    assert.equal(timeouts.size, 1, 'initial idle timer armed');
    const [idleFn] = [...timeouts.values()];
    timeouts.clear();
    idleFn(); // warn(): showModal throws (modal busy) → 1s retry scheduled
    assert.equal(timeouts.size, 1, 'modal-busy retry scheduled');

    // Activity during the retry second must cancel the pending retry even
    // though it lands inside arm()'s 1s throttle window. The timeouts map
    // is the ground truth for "will fire": size 0 means the retry is gone.
    // (Review round 1, D1: only the RETRY is pre-cleared — the main idle
    // timer below must survive throttled activity.)
    fakeNow += 60_000; // the retry was scheduled timeoutMs after lastArmed
    dom.window.dispatchEvent(new dom.window.Event('pointerdown'));
    assert.equal(timeouts.size, 1, 'retry cancelled and a fresh idle timer armed in its place');
    const dialog = dom.window.document.querySelector('dialog.idle');
    assert.equal(dialog.open, false, 'reset dialog must not pop right after activity');

    // A single throttled activity burst (inside the 1s window) must NOT
    // disarm the timer: the wipe still fires on the original schedule.
    fakeNow += 100;
    dom.window.dispatchEvent(new dom.window.Event('pointermove'));
    assert.equal(timeouts.size, 1, 'throttled activity keeps the idle timer armed');

    // And the armed timer still warns once the window elapses.
    modalBusy = false;
    const [freshIdleFn] = [...timeouts.values()];
    timeouts.clear();
    freshIdleFn();
    assert.equal(dialog.open, true, 'idle timer still warns after throttled activity');
  } finally {
    Date.now = prevDateNow;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.clearInterval = prevClearInterval;
    dom.window.close();
  }
});

test('parseCheckoutSessionResponse rejects missing or blank session ids and non-PayMongo URLs', async () => {
  const { parseCheckoutSessionResponse } = await import('../../app/src/kiosk/payment-host.ts');
  assert.deepEqual(
    parseCheckoutSessionResponse({
      checkoutUrl: 'https://checkout.paymongo.com/cs_abc123',
      checkoutSessionId: ' cs_abc123 ',
    }),
    { checkoutUrl: 'https://checkout.paymongo.com/cs_abc123', sessionId: 'cs_abc123' },
  );
  assert.throws(
    () => parseCheckoutSessionResponse({ checkoutUrl: 'https://checkout.paymongo.com/cs_abc123', checkoutSessionId: '' }),
    /could not be initialized/i,
  );
  assert.throws(
    () => parseCheckoutSessionResponse({ checkoutUrl: 'https://checkout.paymongo.com/cs_abc123', checkoutSessionId: '   ' }),
    /could not be initialized/i,
  );
  assert.throws(
    () => parseCheckoutSessionResponse({ checkoutUrl: 'https://checkout.paymongo.com/cs_abc123' }),
    /could not be initialized/i,
  );
  assert.throws(
    () => parseCheckoutSessionResponse({ checkoutUrl: 'https://evil.example/pay', checkoutSessionId: 'cs_abc123' }),
    /not a PayMongo page/i,
  );
});

test('checkout form name and phone maxlength match placeOrder server caps', async () => {
  const { JSDOM } = await import('jsdom');
  const html = readFileSync(new URL('../../build/app/kiosk/checkout/index.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html);
  const name = dom.window.document.querySelector('input[name="name"]');
  const phone = dom.window.document.querySelector('input[name="phone"]');
  assert.equal(name?.getAttribute('maxlength'), '100');
  assert.equal(phone?.getAttribute('maxlength'), '32');
  assert.equal(phone?.getAttribute('aria-invalid'), 'false');
  assert.equal(phone?.getAttribute('data-error'), 'phone-error');
  assert.ok(dom.window.document.querySelector('[data-phone-count]'));
  assert.ok(dom.window.document.querySelector('#phone-error[data-phone-error][hidden]'));
  dom.window.close();
});

test('mapViewportDiffers detects no-op moves so MapMoveGuard never sticks on identical center and zoom', async () => {
  const { mapViewportDiffers } = await import('../../app/src/kiosk/geo.ts');
  assert.deepEqual(
    mapViewportDiffers({ lat: 9.020509, lng: 125.517591 }, 17, 9.020509, 125.517591, 17),
    { centerChanged: false, zoomChanged: false },
  );
  assert.deepEqual(
    mapViewportDiffers({ lat: 9.020509, lng: 125.517591 }, 15, 9.020509, 125.517591, 17),
    { centerChanged: false, zoomChanged: true },
  );
  assert.deepEqual(
    mapViewportDiffers({ lat: 9.020509, lng: 125.517591 }, 17, 9.021, 125.517591, 17),
    { centerChanged: true, zoomChanged: false },
  );
  assert.deepEqual(
    mapViewportDiffers(null, undefined, 9.020509, 125.517591, 17),
    { centerChanged: true, zoomChanged: true },
  );
});

test('resolveStaffCheckoutSync defers staff updates while checkout submission is in flight', async () => {
  const { resolveStaffCheckoutSync } = await import('../../app/src/kiosk/handoff.ts');
  assert.equal(resolveStaffCheckoutSync(false, false, false), 'noop');
  assert.equal(resolveStaffCheckoutSync(true, true, false), 'noop');
  assert.equal(resolveStaffCheckoutSync(false, true, false), 'apply');
  assert.equal(resolveStaffCheckoutSync(true, false, false), 'apply');
  assert.equal(resolveStaffCheckoutSync(false, true, true), 'defer');
  assert.equal(resolveStaffCheckoutSync(true, false, true), 'defer');
  assert.equal(resolveStaffCheckoutSync(true, true, true), 'defer');
});

test('isSamePinnedLocation only matches an already-pinned draft at (near-)identical coordinates', async () => {
  const { isSamePinnedLocation } = await import('../../app/src/kiosk/handoff.ts');
  const pinned = { pinned: true, lat: 9.02, lng: 125.51 };
  assert.equal(isSamePinnedLocation(pinned, 9.02, 125.51), true);
  assert.equal(isSamePinnedLocation(pinned, 9.02 + 5e-7, 125.51 - 5e-7), true);
  assert.equal(isSamePinnedLocation(pinned, 9.03, 125.51), false);
  assert.equal(isSamePinnedLocation(pinned, 9.02, 125.52), false);
  assert.equal(isSamePinnedLocation({ ...pinned, pinned: false }, 9.02, 125.51), false);
  assert.equal(isSamePinnedLocation(null, 9.02, 125.51), false);
  assert.equal(isSamePinnedLocation(undefined, 9.02, 125.51), false);
});

test('submitCheckoutOrder classifies validation, menu resync, retry, GCash handoff, and placed receipt without JSDOM', async () => {
  const { submitCheckoutOrder } = await import('../../app/src/kiosk/checkout-submit.ts');
  const { menuItems } = await import('../../app/src/data/menu.ts');
  const sampleItem = [...menuItems.values()][0];
  const baseInput = {
    items: [{ id: sampleItem.id, menuItemId: sampleItem.id, name: sampleItem.name, variant: '', price: sampleItem.price, quantity: 1 }],
    orderType: 'Pickup',
    paymentMethod: 'Cash',
    rawName: 'Ana Reyes',
    rawPhone: '09171234567',
    rawAddress: '',
    lat: null,
    lng: null,
    distance: 0,
    isStaff: false,
    fees: [],
    total: sampleItem.price,
    cartKey: 'k1',
    pendingDocId: null,
    pendingNumber: null,
    pendingCart: null,
    idempotencyKey: null,
    catalogItems: [...menuItems.values()],
  };

  // Invalid phone returns focus + touchPhone without calling submitOrder.
  let called = 0;
  const invalid = await submitCheckoutOrder(
    { ...baseInput, rawPhone: '0917' },
    { submitOrder: async () => { called++; return { docId: 'x', telegramSent: true }; } },
  );
  assert.equal(invalid.kind, 'invalid');
  assert.equal(invalid.focus, 'phone');
  assert.equal(invalid.touchPhone, true);
  assert.equal(called, 0);

  // Cash order returns placed with server-authoritative items & total.
  const placed = await submitCheckoutOrder(baseInput, {
    generateIdempotencyKey: () => 'idem123',
    submitOrder: async () => ({
      docId: 'ord_1',
      orderId: 'LU-101',
      statusToken: 'tok_1',
      totalAmount: sampleItem.price + 10,
      items: [{ name: sampleItem.name, variant: '', price: sampleItem.price + 10, quantity: 1 }],
      telegramSent: true,
    }),
  });
  assert.equal(placed.kind, 'placed');
  assert.equal(placed.receipt.orderNumber, 'LU-101');
  assert.equal(placed.receipt.total, sampleItem.price + 10);
  assert.equal(placed.receipt.docId, 'ord_1');

  // On an idempotent retry the server returns the stored contact details; the
  // receipt prefers them over the form values so it matches the kitchen.
  const placedRetry = await submitCheckoutOrder(baseInput, {
    generateIdempotencyKey: () => 'idem-retry',
    submitOrder: async () => ({
      docId: 'ord_1',
      orderId: 'LU-101',
      totalAmount: sampleItem.price,
      customerName: 'Ana Reyes Santos',
      customerPhone: '09179876543',
      customerAddress: 'Pickup',
    }),
  });
  assert.equal(placedRetry.kind, 'placed');
  assert.equal(placedRetry.receipt.customerName, 'Ana Reyes Santos');
  assert.equal(placedRetry.receipt.customerPhone, '09179876543');

  // Shopper GCash order returns needs-payment with PendingPayment handoff.
  const gcash = await submitCheckoutOrder(
    { ...baseInput, paymentMethod: 'GCash' },
    {
      generateIdempotencyKey: () => 'idem456',
      submitOrder: async () => ({ docId: 'ord_2', orderId: 'LU-102', totalAmount: sampleItem.price, telegramSent: true }),
    },
  );
  assert.equal(gcash.kind, 'needs-payment');
  assert.equal(gcash.pending.orderDocId, 'ord_2');

  // A fee-carrying GCash order sends the food-only amount to PayMongo while
  // the receipt total stays fee-inclusive.
  const gcashWithFee = await submitCheckoutOrder(
    { ...baseInput, paymentMethod: 'GCash', fees: [{ label: 'Delivery fee', amount: 40 }], total: sampleItem.price + 40 },
    {
      generateIdempotencyKey: () => 'idem457',
      submitOrder: async () => ({
        docId: 'ord_3',
        orderId: 'LU-103',
        totalAmount: sampleItem.price + 40,
        items: [{ name: sampleItem.name, variant: '', price: sampleItem.price, quantity: 1 }],
        fees: [{ label: 'Delivery fee', amount: 40 }],
      }),
    },
  );
  assert.equal(gcashWithFee.kind, 'needs-payment');
  assert.equal(gcashWithFee.pending.amount, sampleItem.price);
  assert.equal(gcashWithFee.pending.receipt.total, sampleItem.price + 40);

  // GCash retry with an existing pending doc still calls placeOrder with the
  // same idempotency key so corrected contact details persist server-side,
  // and the handoff receipt prefers the server-returned contact fields.
  let gcashRetryKey;
  const gcashRetry = await submitCheckoutOrder(
    {
      ...baseInput, paymentMethod: 'GCash', pendingDocId: 'ord_9', pendingNumber: 'LU-109',
      pendingCart: 'k1', idempotencyKey: 'idem-retry-9', rawName: 'Ana Corrected', rawPhone: '09170001111',
    },
    {
      submitOrder: async (_order, key) => {
        gcashRetryKey = key;
        return {
          docId: 'ord_9', orderId: 'LU-109', totalAmount: sampleItem.price,
          customerName: 'Ana Corrected', customerPhone: '09170001111', customerAddress: 'Pickup',
          telegramSent: true,
        };
      },
    },
  );
  assert.equal(gcashRetryKey, 'idem-retry-9', 'pending GCash retry reuses the same idempotency key');
  assert.equal(gcashRetry.kind, 'needs-payment');
  assert.equal(gcashRetry.pending.orderDocId, 'ord_9');
  assert.equal(gcashRetry.pending.receipt.customerName, 'Ana Corrected');
  assert.equal(gcashRetry.pending.receipt.customerPhone, '09170001111');

  // already-exists clears pending state and asks the shopper to retry.
  const conflict = await submitCheckoutOrder(baseInput, {
    submitOrder: async () => ({ docId: null, telegramSent: false, errorCode: 'already-exists' }),
  });
  assert.equal(conflict.kind, 'retry');
  assert.equal(conflict.clearPending, true);

  // failed-precondition triggers live menu resync and returns cart-refreshed when item went OOS.
  const resynced = await submitCheckoutOrder(baseInput, {
    submitOrder: async () => ({ docId: null, telegramSent: false, errorCode: 'failed-precondition' }),
    loadMenuConfig: async () => ({ items: { [sampleItem.id]: { outOfStock: true } }, customItems: {} }),
  });
  assert.equal(resynced.kind, 'cart-refreshed');
  assert.equal(resynced.updatedItems.length, 0);
  assert.equal(resynced.clearPending, true);

  // Price mismatch with an UNVERIFIED menu refresh (null or a throw) must not
  // wipe the cart: the mismatch may only mean the client never loaded a live
  // price override. The cart and pending idempotency state survive for a retry.
  const mismatchSubmit = async () => ({
    docId: null, telegramSent: false, errorCode: 'invalid-argument', errorMessage: `Price mismatch for ${sampleItem.name}`,
  });
  for (const loadMenuConfig of [
    async () => null,
    async () => { throw new Error('menu config unreachable'); },
  ]) {
    const unverified = await submitCheckoutOrder(baseInput, { submitOrder: mismatchSubmit, loadMenuConfig });
    assert.equal(unverified.kind, 'retry');
    assert.equal(unverified.clearPending, false);
    assert.notEqual(unverified.resetCart, true);
    assert.match(unverified.message, /could not verify/i);
  }

  // Price mismatch with a VERIFIED config showing the new price resyncs the
  // cart in place instead of resetting it.
  const plainItem = [...menuItems.values()].find((i) => !i.isHeader && !i.variants?.length);
  assert.ok(plainItem, 'test fixture needs a variant-free menu item');
  const plainInput = {
    ...baseInput,
    items: [{ id: plainItem.id, menuItemId: plainItem.id, name: plainItem.name, variant: '', price: plainItem.price, quantity: 1 }],
    total: plainItem.price,
  };
  const priceResynced = await submitCheckoutOrder(plainInput, {
    submitOrder: async () => ({
      docId: null, telegramSent: false, errorCode: 'invalid-argument', errorMessage: `Price mismatch for ${plainItem.name}`,
    }),
    loadMenuConfig: async () => ({ items: { [plainItem.id]: { price: plainItem.price + 5 } }, customItems: {} }),
  });
  assert.equal(priceResynced.kind, 'cart-refreshed');
  assert.equal(priceResynced.updatedItems[0].price, plainItem.price + 5);

  // Price mismatch with a VERIFIED config that explains nothing (genuinely
  // stale bundle/catalog drift) keeps the reset recovery.
  const verifiedReset = await submitCheckoutOrder(baseInput, {
    submitOrder: mismatchSubmit,
    loadMenuConfig: async () => ({ items: {}, customItems: {} }),
  });
  assert.equal(verifiedReset.kind, 'retry');
  assert.equal(verifiedReset.resetCart, true);
  assert.equal(verifiedReset.clearPending, true);

  // Actionable server validation wording passes through verbatim instead of
  // the generic name/phone/address copy; cart and pending state survive.
  for (const message of [
    'Order total is too large',
    'Fees can total at most 50000',
    'fees must be a list',
    'An order can have at most 8 fees',
    'Each fee needs a name',
    'Valid PH mobile number is required',
    'Delivery map pin is required',
    'Delivery address is required',
    'Invalid order type',
    'Invalid payment method',
  ]) {
    const passed = await submitCheckoutOrder(baseInput, {
      submitOrder: async () => ({ docId: null, errorCode: 'invalid-argument', errorMessage: message }),
      loadMenuConfig: async () => ({ items: {}, customItems: {} }),
    });
    assert.equal(passed.kind, 'retry', message);
    assert.equal(passed.message, message);
    assert.equal(passed.clearPending, false);
    assert.notEqual(passed.resetCart, true);
  }

  // Unlisted invalid-argument wording keeps the generic copy.
  const generic = await submitCheckoutOrder(baseInput, {
    submitOrder: async () => ({ docId: null, errorCode: 'invalid-argument', errorMessage: 'Something internal exploded' }),
    loadMenuConfig: async () => ({ items: {}, customItems: {} }),
  });
  assert.equal(generic.kind, 'retry');
  assert.match(generic.message, /check your name/i);

  // Server placement time wins on the receipt; a missing one keeps device time.
  const timed = await submitCheckoutOrder(baseInput, {
    now: () => new Date('2026-01-01T00:00:00Z'),
    generateIdempotencyKey: () => 'idem-time',
    submitOrder: async () => ({
      docId: 'ord_t1', orderId: 'LU-T1', totalAmount: sampleItem.price, timestampMs: Date.UTC(2026, 11, 9, 16, 30),
    }),
  });
  assert.equal(timed.kind, 'placed');
  assert.equal(timed.receipt.timeStr, '2026-12-10  00:30', 'receipt shows the server time in PHT, not the device stamp');
  assert.equal(timed.receipt.serverTimeMs, Date.UTC(2026, 11, 9, 16, 30));

  const untimed = await submitCheckoutOrder(baseInput, {
    now: () => new Date('2026-01-01T12:34:00Z'),
    generateIdempotencyKey: () => 'idem-untimed',
    submitOrder: async () => ({ docId: 'ord_t2', orderId: 'LU-T2', totalAmount: sampleItem.price }),
  });
  assert.equal(untimed.kind, 'placed');
  assert.equal(untimed.receipt.serverTimeMs, undefined, 'no server time means no serverTimeMs field');
});
