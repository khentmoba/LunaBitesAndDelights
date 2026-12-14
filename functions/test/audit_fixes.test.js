const test = require('node:test');
const assert = require('node:assert/strict');

const { applyOrderFees, assertOrderTotalWithinCeiling, MAX_ORDER_TOTAL } = require('../lib/orders/fees');
const { assertClientAmountMatchesServer, expectedPersistedOrderTotal, persistCheckoutSession, validateAndPriceItems } = require('../lib/payments/create_checkout');
const {
  expectedPaidAmountPhp,
  markOrderPaidOnce,
  PAYMENT_EXCEPTIONS_COLLECTION,
  recordPaymentException,
} = require('../lib/payments/paymongo');
const { fetchActiveOrders, kdsMirrorDoc, resetKdsIndexMissingCache } = require('../lib/orders/kds');
const { isStaleUnpaidOrder, STALE_UNPAID_AGE_MS, sweepStaleUnpaidOrders } = require('../lib/orders/expire_unpaid');
const {
  matchesIdempotentOrder,
  orderIdentityFingerprint,
  orderIdentityIdFingerprint,
  orderCartFingerprint,
  legacyOrderPayloadFingerprint,
  orderPayloadFingerprint,
} = require('../lib/orders/place_order');
const { loadMenuConfig, invalidateMenuConfigCache } = require('../lib/menu/overrides');
const { isGcashEnabled } = require('../lib/util/gcash');
const { pinIndexDocId, staffPinPepperFromEnv } = require('../lib/auth/verify_staff');
const { isValidPhMobile, phonePlaceRateKey, phoneRateKeyPart } = require('../lib/orders/place_order');
const { evaluateProdConfigHealth } = require('../scripts/check-prod-config');

test('GCash kill switch: off by default, on only for the explicit true value (audit 2026-12-10)', async () => {
  assert.equal(isGcashEnabled({}), false);
  assert.equal(isGcashEnabled({ LUNA_GCASH_ENABLED: '' }), false);
  assert.equal(isGcashEnabled({ LUNA_GCASH_ENABLED: 'false' }), false);
  assert.equal(isGcashEnabled({ LUNA_GCASH_ENABLED: 'yes' }), false);
  assert.equal(isGcashEnabled({ LUNA_GCASH_ENABLED: 'true' }), true);
  assert.equal(isGcashEnabled({ LUNA_GCASH_ENABLED: ' TRUE ' }), true);

  // Behavioral (CODING_STANDARDS.md, 2026-12-12 audit): drive both compiled
  // entry points with the switch unset. Each kill-switch check must sit
  // after its fast path (D1) — placeOrder after the idempotent dedupe
  // return, createCheckoutSession after the alreadyPaid return — so orders
  // minted while the switch was on still dedupe/receipt instead of bouncing
  // the shopper into a duplicate. A GCash order placed with an idempotency
  // key that matches an existing committed doc must dedupe SUCCESSFULLY
  // (switch on or off); a brand-new GCash order must refuse
  // failed-precondition while the switch is off.
  const { placeOrder } = require('../lib/orders/place_order');
  const { createCheckoutSession } = require('../lib/payments/create_checkout');
  const { orderPayloadFingerprint, idempotentOrderDocId } = require('../lib/orders/place_order');
  const firestoreMod = require('firebase-admin/firestore');
  const securityMod = require('../lib/util/security');
  const origGetFirestore = firestoreMod.getFirestore;
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  const savedGcashEnv = process.env.LUNA_GCASH_ENABLED;
  delete process.env.LUNA_GCASH_ENABLED;

  const store = new Map();
  const docRefFor = (col, id) => {
    const key = `${col}/${id}`;
    return {
      id,
      async get() {
        const data = store.get(key);
        return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
      },
      async set(payload, opts) {
        const prev = opts?.merge ? (store.get(key) || {}) : {};
        store.set(key, { ...prev, ...payload });
      },
      async update(payload) {
        const prev = store.get(key) || {};
        store.set(key, { ...prev, ...payload });
      },
      async delete() { store.delete(key); },
    };
  };
  const fakeDb = {
    collection(name) {
      return { doc: (id) => docRefFor(name, id) };
    },
    async runTransaction(fn) {
      return fn({
        get: (ref) => ref.get(),
        set: (ref, payload, opts) => { ref.set(payload, opts); },
        update: (ref, payload) => { ref.update(payload); },
        delete: (ref) => { ref.delete(); },
      });
    },
  };

  const gcashOrder = {
    type: 'Pickup',
    paymentMethod: 'GCash',
    customerName: 'Juan Dela Cruz',
    customerPhone: '09171234567',
    items: [{ name: 'French Fries', price: 60, quantity: 1 }],
    idempotencyKey: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  };
  // Seed the committed doc the dedupe fast path matches. matchesIdempotentOrder
  // checks `existing.idempotencyHash === currentHash` first, so seed that one
  // field with the real fingerprint of the request's canonical input (built
  // with the real helper so a fingerprint-algorithm change breaks this test
  // loudly instead of silently passing through the gate). The other stored
  // fields mirror what placeOrder persists for a committed Pickup GCash order.
  const seededInput = {
    entryType: 'Kiosk',
    type: 'Pickup',
    paymentMethod: 'GCash',
    customerName: 'Juan Dela Cruz',
    customerPhone: '09171234567',
    customerAddress: 'Pickup',
    lat: null,
    lng: null,
    items: [{ name: 'French Fries', variant: '', price: 60, quantity: 1 }],
    fees: [],
  };
  const seededDocId = idempotentOrderDocId(gcashOrder.idempotencyKey);
  // GATE-ORDER note (2026-12-12): the dedupe fast path lives in placeOrder;
  // a matching committed doc means the kill-switch check (placed after the
  // dedupe branch) is never reached — proving gate order behaviorally.
  store.set(`orders/${seededDocId}`, {
    ...seededInput,
    idempotencyHash: orderPayloadFingerprint(seededInput),
    orderId: 'ORD-TEST-1',
    totalAmount: 60,
    status: 'Pending',
    paymentStatus: 'AWAITING_PAYMENT',
    // Real-format token (24 random bytes base64url): verifyStatusToken
    // regex-gates both sides, so a hand-made string would 401 the checkout
    // proof check before the kill-switch gate is ever reached.
    statusToken: require('../lib/orders/order_status').generateStatusToken(),
    checkoutSessionId: 'cs_seeded_1',
    timestamp: { toMillis: () => 1_700_000_000_000 },
  });

  firestoreMod.getFirestore = () => fakeDb;
  securityMod.enforceFixedWindowRateLimit = async () => {};
  // loadMenuConfig reads config/menu via db; stub the compiled module's
  // export used by placeOrder (it destructures at call time in this
  // codebase's compiled output — verify by the dedupe succeeding).
  const menuOverrides = require('../lib/menu/overrides');
  const origLoadMenuConfig = menuOverrides.loadMenuConfig;
  menuOverrides.loadMenuConfig = async () => ({
    items: [],
    customItems: [],
    overrides: {},
    fees: [],
    storeOpen: true,
  });
  try {
    // New GCash order (no matching committed doc): kill switch refuses.
    await assert.rejects(
      () => placeOrder.run({
        data: { ...gcashOrder, idempotencyKey: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff' },
        auth: undefined,
        rawRequest: { headers: {} },
      }),
      (err) => err && err.code === 'failed-precondition' && /GCash payment is not available yet/.test(err.message),
      'new GCash order must be refused while the kill switch is off',
    );
    // Retry of the order minted while the switch was on: dedupes through
    // the fast path even with the switch off (gate sits after dedupe).
    const deduped = await placeOrder.run({
      data: gcashOrder,
      auth: undefined,
      rawRequest: { headers: {} },
    });
    assert.equal(deduped.success, true, 'retry of a committed GCash order dedupes past the kill switch');
    assert.equal(deduped.docId, seededDocId);

    // createCheckoutSession gate (same D1 shape): an AWAITING_PAYMENT order
    // is refused while the switch is off, but an already-paid order returns
    // the receipt fast path (alreadyPaid) BEFORE the gate — the gate comes
    // after `if (isOrderAlreadyPaid(orderData))`.
    const seededToken = store.get(`orders/${seededDocId}`).statusToken;
    const checkoutReq = (docId, extra = {}) => ({
      data: {
        orderDocId: docId,
        orderId: 'ORD-TEST-1',
        amount: 60,
        statusToken: seededToken,
        ...extra,
      },
      auth: undefined,
      rawRequest: { headers: {} },
    });
    await assert.rejects(
      () => createCheckoutSession.run(checkoutReq(seededDocId)),
      (err) => err && err.code === 'failed-precondition' && /GCash payment is not available yet/.test(err.message),
      'unpaid GCash checkout must be refused while the kill switch is off',
    );
    const paidDoc = { ...store.get(`orders/${seededDocId}`), paymentStatus: 'PAID' };
    store.set(`orders/${seededDocId}`, paidDoc);
    const alreadyPaid = await createCheckoutSession.run(checkoutReq(seededDocId));
    assert.equal(alreadyPaid.success, true);
    assert.equal(alreadyPaid.alreadyPaid, true, 'paid order reaches the receipt before the kill-switch gate');
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
    securityMod.enforceFixedWindowRateLimit = origLimiter;
    menuOverrides.loadMenuConfig = origLoadMenuConfig;
    if (savedGcashEnv === undefined) delete process.env.LUNA_GCASH_ENABLED;
    else process.env.LUNA_GCASH_ENABLED = savedGcashEnv;
  }
});

test('REL-2: the per-person budget key is scoped to IP+phone (D1)', () => {
  // Behavior (CODING_STANDARDS.md): the exported key builder must carry the
  // IP, so a key built for one network never equals another network's key
  // for the same phone, and every accepted spelling shares one budget.
  const key = phonePlaceRateKey('203.0.113.5', '09171234567');
  assert.equal(key, 'orders:place:phone:203.0.113.5:639171234567');
  assert.equal(phonePlaceRateKey('203.0.113.5', '+63 917-123-4567'), key);
  assert.notEqual(phonePlaceRateKey('198.51.100.7', '09171234567'), key);
  assert.notEqual(phonePlaceRateKey('203.0.113.5', '09181234567'), key);
});

test('B-2: placeOrder does not charge the per-phone budget for local validation rejects', async () => {
  // Behavior (D2): drive the real callable with a counting limiter. A
  // Delivery order missing its address, a Delivery order missing its pin,
  // and a Pickup with a malformed idempotency key must all reject BEFORE
  // the per-phone charge, while the per-IP flood brake still fires. If the
  // validation order regresses, the phone-key counter goes non-zero.
  const { placeOrder } = require('../lib/orders/place_order');
  const securityMod = require('../lib/util/security');
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  const charged = [];
  securityMod.enforceFixedWindowRateLimit = async (key) => { charged.push(key); };
  const base = {
    type: 'Delivery',
    paymentMethod: 'Cash',
    customerName: 'Juan Dela Cruz',
    customerPhone: '09171234567',
    customerAddress: 'Purok 5, Magallanes',
    lat: 9.02,
    lng: 125.52,
    items: [{ name: 'French Fries', price: 60, quantity: 1 }],
  };
  const cases = [
    { label: 'missing address', data: { ...base, customerAddress: '' }, expect: 'Delivery address is required' },
    { label: 'missing pin', data: { ...base, lat: undefined, lng: undefined }, expect: 'Delivery map pin is required' },
    { label: 'malformed key', data: { ...base, type: 'Pickup', idempotencyKey: 'bad!' }, expect: 'Invalid idempotencyKey' },
  ];
  try {
    for (const c of cases) {
      charged.length = 0;
      await assert.rejects(
        () => placeOrder.run({ data: c.data, auth: undefined, rawRequest: { headers: {} } }),
        (err) => err && err.code === 'invalid-argument' && err.message.includes(c.expect),
        c.label,
      );
      const phoneCharges = charged.filter((k) => k.includes(':phone:'));
      assert.equal(phoneCharges.length, 0, `${c.label}: phone budget must not be charged`);
      assert.ok(charged.some((k) => k.includes(':ip:')), `${c.label}: per-IP flood brake still fires`);
    }
  } finally {
    securityMod.enforceFixedWindowRateLimit = origLimiter;
  }
});

test('REL-2: phoneRateKeyPart normalizes every accepted PH mobile spelling to one budget', () => {
  const expected = '639171234567';
  for (const spelling of ['09171234567', '+639171234567', '639171234567', '63 917 123 4567', '0917 123 4567', '+63 917-123-4567']) {
    assert.equal(isValidPhMobile(spelling), true, spelling);
    assert.equal(phoneRateKeyPart(spelling), expected, spelling);
  }
  // Distinct numbers stay distinct budgets (the shared-NAT fix depends on it).
  assert.notEqual(phoneRateKeyPart('09181234567'), expected);
  assert.notEqual(phoneRateKeyPart('639171234568'), expected);
});

test('B2: applyOrderFees refuses unpaid GCash orders and allows paid GCash or Cash orders', async () => {
  const makeDb = (docData) => {
    let written = null;
    const db = {
      async runTransaction(fn) {
        return fn({
          get: async () => ({ exists: true, data: () => ({ ...docData }) }),
          update: (_ref, patch) => { written = patch; },
          set: () => {},
        });
      },
    };
    return { db, getWritten: () => written };
  };

  const unpaidGcash = makeDb({
    status: 'Pending',
    paymentMethod: 'GCash',
    paymentStatus: 'AWAITING_PAYMENT',
    items: [{ name: 'Shawarma Wrap', price: 99, quantity: 1 }],
    totalAmount: 99,
  });
  await assert.rejects(
    () => applyOrderFees(unpaidGcash.db, { id: 'ord_gcash_1' }, [{ label: 'Delivery fee', amount: 30 }], 'staff_1'),
    (err) => err && err.code === 'failed-precondition',
  );
  assert.equal(unpaidGcash.getWritten(), null);

  const paidGcash = makeDb({
    status: 'Pending',
    paymentMethod: 'GCash',
    paymentStatus: 'PAID',
    items: [{ name: 'Shawarma Wrap', price: 99, quantity: 1 }],
    totalAmount: 99,
  });
  const outcome = await applyOrderFees(paidGcash.db, { id: 'ord_gcash_2' }, [{ label: 'Delivery fee', amount: 30 }], 'staff_1');
  assert.equal(outcome.changed, true);
  assert.equal(outcome.totals.totalAmount, 129);
});

test('B3: persistCheckoutSession preserves existing fees in totalAmount and expectedPaidAmountPhp prefers verifiedTotal', async () => {
  let savedPatch = null;
  const fakeDb = {
    async runTransaction(fn) {
      return fn({
        get: async () => ({
          exists: true,
          data: () => ({
            paymentMethod: 'GCash',
            status: 'Pending',
            paymentStatus: 'AWAITING_PAYMENT',
            fees: [{ label: 'Delivery fee', amount: 40 }],
          }),
        }),
        set: (_ref, patch) => { savedPatch = patch; },
      });
    },
  };
  await persistCheckoutSession(
    fakeDb,
    { id: 'ord_fee_gcash' },
    { sessionId: 'cs_1234', checkoutUrl: 'https://checkout.paymongo.com/cs_1234' },
    200,
    1_700_000_000_000,
  );
  assert.equal(savedPatch.verifiedTotal, 200);
  assert.equal(savedPatch.totalAmount, 240);
  assert.equal(expectedPaidAmountPhp(savedPatch), 200);
  assert.equal(expectedPaidAmountPhp({ totalAmount: 150 }), 150);
});

test('expectedPaidAmountPhp: a fee-carrying legacy order without verifiedTotal settles food-only', () => {
  // PayMongo only ever charges the food-only total; totalAmount includes the
  // staff fees. Without the fallback this expected the fee-inclusive total
  // and queued verified money as amount_mismatch (audit finding 5).
  assert.equal(
    expectedPaidAmountPhp({ totalAmount: 240, fees: [{ label: 'Delivery fee', amount: 40 }] }),
    200,
  );
  // verifiedTotal still wins when present, and a fee-free order is unchanged.
  assert.equal(
    expectedPaidAmountPhp({ totalAmount: 240, verifiedTotal: 190, fees: [{ label: 'Delivery fee', amount: 40 }] }),
    190,
  );
  assert.equal(expectedPaidAmountPhp({ totalAmount: 150, fees: [] }), 150);
  assert.equal(expectedPaidAmountPhp({ totalAmount: 150 }), 150);
});

test('D1: recordPaymentException writes durable OPEN record and markOrderPaidOnce reports refusal details', async () => {
  const written = new Map();
  const fakeDb = {
    collection(col) {
      return {
        doc(id) {
          return {
            async get() {
              return { exists: false, data: () => undefined };
            },
            async set(payload) {
              written.set(`${col}/${id}`, payload);
            },
          };
        },
      };
    },
  };
  await recordPaymentException(fakeDb, {
    sessionId: 'cs_orphan_1',
    paymentId: 'pay_99',
    orderDocId: 'ord_missing',
    referenceNumber: 'LU-123',
    paidCentavos: 9900,
    expectedCentavos: 12000,
    reason: 'amount_mismatch',
    source: 'webhook',
  });
  const saved = written.get(`${PAYMENT_EXCEPTIONS_COLLECTION}/cs_orphan_1`);
  assert.ok(saved);
  assert.equal(saved.status, 'OPEN');
  assert.equal(saved.paidCentavos, 9900);
  assert.equal(saved.source, 'webhook');

  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  let refusal = null;
  try {
    firestoreMod.getFirestore = () => ({
      runTransaction: (fn) => fn({
        get: async () => ({
          exists: true,
          data: () => ({
            paymentStatus: 'AWAITING_PAYMENT',
            checkoutSessionId: 'cs_live',
            totalAmount: 120,
          }),
        }),
        set() {},
      }),
    });
    const res = await markOrderPaidOnce(
      { id: 'ord_mismatch' },
      'pay_1',
      '',
      'cs_live',
      9900,
      { onRefusal: (info) => { refusal = info; } },
    );
    assert.deepEqual(res, { transitioned: false, alreadyPaid: false });
    assert.ok(refusal);
    assert.match(refusal.reason, /amount_mismatch/);
    assert.equal(refusal.expectedCentavos, 12000);
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('D2: a different paid payment on an already-paid order is refused, not reported already_paid', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  let refusal = null;
  try {
    firestoreMod.getFirestore = () => ({
      runTransaction: (fn) => fn({
        get: async () => ({
          exists: true,
          data: () => ({
            paymentStatus: 'PAID',
            paymongoPaymentId: 'pay_first',
            checkoutSessionId: 'cs_live',
            totalAmount: 120,
          }),
        }),
        set() {},
      }),
    });
    const res = await markOrderPaidOnce(
      { id: 'ord_double' },
      'pay_second',
      '',
      'cs_live',
      12000,
      { onRefusal: (info) => { refusal = info; } },
    );
    assert.deepEqual(res, { transitioned: false, alreadyPaid: false });
    assert.ok(refusal);
    assert.match(refusal.reason, /duplicate_payment/);
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('D6: a resolved exception keeps its status, and a failed read retries then always stamps (audit P-2)', async () => {
  // Review rounds 1-2 (D4/D6/D7) + audit P-2: stamping `status: 'OPEN'`
  // WITHOUT knowing the stored value would resurrect a RESOLVED exception,
  // but writing NO status keeps the OPEN count's bounded missing-status
  // scan alive forever. The fake path now retries the read once: a
  // RESOLVED seen on either read keeps its (absent) status key; only a
  // doubly-unreadable row is stamped OPEN. The production transaction path
  // still throws instead of writing at all (webhook 500 -> PayMongo
  // redelivery re-reads cleanly); this minimal fake has no transaction, so
  // it exercises the retry-then-stamp direct-write branch.
  const writes = [];
  let getImpl = async () => ({ exists: true, data: () => ({ status: 'RESOLVED' }) });
  const dbFor = (get) => ({
    collection() {
      return {
        doc() {
          return {
            get,
            async set(payload) { writes.push(payload); },
          };
        },
      };
    },
  });

  await recordPaymentException(
    dbFor(async () => ({ exists: true, data: () => ({ status: 'RESOLVED' }) })),
    { sessionId: 'cs_resolved', reason: 'amount_mismatch', source: 'webhook' },
  );
  assert.equal('status' in writes[0], false, 'a resolved exception must not reopen');

  // Transient failure, retry succeeds and sees RESOLVED: still no reopen.
  writes.length = 0;
  let transientCalls = 0;
  await recordPaymentException(
    dbFor(async () => {
      transientCalls += 1;
      if (transientCalls === 1) throw new Error('transient read failure');
      return { exists: true, data: () => ({ status: 'RESOLVED' }) };
    }),
    { sessionId: 'cs_read_retry_resolved', reason: 'amount_mismatch', source: 'webhook' },
  );
  assert.equal(writes.length, 1);
  assert.equal('status' in writes[0], false, 'a RESOLVED seen on retry is never resurrected');

  // Permanently unreadable: the row is stamped OPEN rather than left
  // status-less (which would keep the count scan alive — audit P-2).
  writes.length = 0;
  await recordPaymentException(
    dbFor(async () => { throw new Error('transient read failure'); }),
    { sessionId: 'cs_read_fail', reason: 'amount_mismatch', source: 'webhook' },
  );
  assert.equal(writes.length, 1);
  assert.equal(writes[0].status, 'OPEN', 'a doubly-unreadable row is stamped OPEN, never left status-less');
});

test('C2 + B7: fetchActiveOrders uses status-in fast path on kds_orders and kdsMirrorDoc refreshes ts on late paidAt', async () => {
  const whereCalls = [];
  const orderByCalls = [];
  const limitCalls = [];
  const fakeDb = {
    collection() {
      const q = {
        where(field, op, val) {
          whereCalls.push({ field, op, val });
          return q;
        },
        orderBy(field, dir) {
          orderByCalls.push({ field, dir });
          return q;
        },
        limit(n) {
          limitCalls.push(n);
          return q;
        },
        select() { return q; },
        async get() {
          return {
            empty: false,
            docs: [
              {
                id: 'ord_old',
                data: () => ({
                  orderNumber: 'LU-1',
                  status: 'Pending',
                  total: 99,
                  timestamp: '2026-11-20T08:00:00.000Z',
                }),
              },
              {
                id: 'ord_new',
                data: () => ({
                  orderNumber: 'LU-2',
                  status: 'Preparing',
                  total: 150,
                  timestamp: '2026-11-24T08:00:00.000Z',
                }),
              },
            ],
          };
        },
      };
      return q;
    },
  };
  const res = await fetchActiveOrders(fakeDb, {
    includeCompleted: false,
    summaryOnly: true,
    maxDocs: 50,
    useMirror: true,
    nowMs: Date.parse('2026-11-25T00:00:00.000Z'),
  });
  assert.deepEqual(whereCalls, [{ field: 'status', op: 'in', val: ['Pending', 'Preparing', 'Ready'] }]);
  // P1: the indexed fast path orders by ts desc and stops at the caller's
  // limit + 1 sentinel instead of reading the whole active window.
  assert.deepEqual(orderByCalls, [{ field: 'ts', dir: 'desc' }]);
  assert.deepEqual(limitCalls, [51]);
  assert.deepEqual(res.orders.map((o) => o.id), ['ord_new', 'ord_old']);
  assert.equal(res.truncated, false);

  // Truncated fast path (>MAX_SCAN_DOCS active docs): the unordered
  // status-in subset is served newest-first ON THE SAME PAGE with
  // truncated=true (L2) instead of a second ts-ordered page — the missing-
  // index fee stays one page per poll, the banner/backoff engage, and the
  // freshest ticket is never hidden. This scenario simulates the
  // missing-index window: the ordered fast path fails with a missing-index
  // error, so the fake's status query serves the whole unordered overflow
  // window (limit ignored, as an unordered scan would).
  const { MAX_SCAN_DOCS } = require('../lib/orders/kds');
  const overflowDocs = Array.from({ length: MAX_SCAN_DOCS + 1 }, (_, i) => ({
    id: `ord_overflow_${i}`,
    data: () => ({
      orderNumber: `LU-OV-${i}`,
      status: 'Pending',
      total: 10,
      timestamp: '2026-11-24T08:00:00.000Z',
    }),
  }));
  const orderedDocs = [
    {
      id: 'ord_latest',
      data: () => ({
        orderNumber: 'LU-LATEST',
        status: 'Pending',
        total: 42,
        timestamp: '2026-11-24T23:00:00.000Z',
        ts: { toDate: () => new Date('2026-11-24T23:00:00.000Z') },
      }),
    },
  ];
  const fallthroughDb = {
    collection() {
      let whereField = null;
      let sawOrderBy = false;
      const q = {
        where(field) {
          whereField = field;
          return q;
        },
        orderBy() { sawOrderBy = true; return q; },
        limit() { return q; },
        select() { return q; },
        startAfter() { return q; },
        async get() {
          if (whereField === 'status' && sawOrderBy) {
            const err = new Error('The query requires an index');
            err.code = 9;
            throw err;
          }
          if (whereField === 'status') {
            return { empty: false, docs: overflowDocs };
          }
          return { empty: orderedDocs.length === 0, docs: orderedDocs };
        },
      };
      return q;
    },
  };
  const fallthrough = await fetchActiveOrders(fallthroughDb, {
    includeCompleted: false,
    summaryOnly: true,
    maxDocs: 5,
    useMirror: true,
    nowMs: Date.parse('2026-11-25T00:00:00.000Z'),
  });
  assert.equal(fallthrough.truncated, true, 'truncated unordered subset reports truncated so the board banner and poll backoff engage');
  assert.deepEqual(
    fallthrough.orders.map((o) => o.id),
    ['ord_overflow_0', 'ord_overflow_1', 'ord_overflow_2', 'ord_overflow_3', 'ord_overflow_4'],
    'truncated unordered subset is served newest-first on the same page (no second scan page) with the freshest ticket visible',
  );

  // Ordered fast path sentinel: Firestore never returns more docs than its
  // limit, so exactly maxDocs + 1 docs (the sentinel hit) must report
  // truncated=true and serve the newest maxDocs — the previous
  // `docs.length > fastPathLimit` comparison could never fire and silently
  // dropped older still-active tickets once the (status, ts) index deploys.
  // This fake respects limit(n): maxDocs=3 against 10 active docs returns 4.
  const sentinelBase = Date.parse('2026-11-24T00:00:00.000Z');
  const sentinelDocs = Array.from({ length: 10 }, (_, i) => ({
    id: `ord_sentinel_${i}`,
    data: () => ({
      orderNumber: `LU-S-${i}`,
      status: 'Pending',
      total: 10,
      timestamp: new Date(sentinelBase + i * 60_000).toISOString(),
      ts: { toDate: () => new Date(sentinelBase + i * 60_000) },
    }),
  }));
  let sentinelFastPathCalls = 0;
  const sentinelDb = {
    collection() {
      let sawOrderBy = false;
      let pageLimit = null;
      const q = {
        where() { return q; },
        orderBy() { sawOrderBy = true; return q; },
        limit(n) { pageLimit = n; return q; },
        select() { return q; },
        startAfter() { return q; },
        async get() {
          if (sawOrderBy) {
            sentinelFastPathCalls += 1;
            const docs = sentinelDocs.slice(0, pageLimit ?? sentinelDocs.length);
            return { empty: docs.length === 0, docs };
          }
          return { empty: true, docs: [] };
        },
      };
      return q;
    },
  };
  const sentinel = await fetchActiveOrders(sentinelDb, {
    includeCompleted: false,
    summaryOnly: true,
    maxDocs: 3,
    useMirror: true,
    nowMs: Date.parse('2026-11-25T00:00:00.000Z'),
  });
  assert.equal(sentinel.truncated, true, 'sentinel hit (maxDocs + 1 docs) must report truncated');
  assert.equal(sentinel.orders.length, 3, 'ordered overflow serves exactly the newest maxDocs page');
  assert.equal(sentinelFastPathCalls, 1, 'ordered overflow must not fall through to the paged scan');

  // F10: truncation is about the board actually being cut, not the raw
  // snapshot. maxDocs+1 docs whose sentinel (oldest, since the ordered
  // path is ts-desc) is outside the 7-day lookback serve a complete
  // maxDocs set — reporting truncated would engage the partial-board
  // banner and poll backoff for nothing.
  const nowMsF10 = Date.parse('2026-11-25T00:00:00.000Z');
  const lookbackF10 = nowMsF10 - 7 * 24 * 60 * 60 * 1000;
  const f10Docs = [
    { id: 'ord_f10_new', data: () => ({ orderNumber: 'LU-F10-N', status: 'Pending', total: 10, timestamp: new Date(nowMsF10 - 60_000).toISOString(), ts: { toDate: () => new Date(nowMsF10 - 60_000) } }) },
    { id: 'ord_f10_mid', data: () => ({ orderNumber: 'LU-F10-M', status: 'Pending', total: 10, timestamp: new Date(nowMsF10 - 120_000).toISOString(), ts: { toDate: () => new Date(nowMsF10 - 120_000) } }) },
    { id: 'ord_f10_old', data: () => ({ orderNumber: 'LU-F10-O', status: 'Pending', total: 10, timestamp: new Date(lookbackF10 - 3_600_000).toISOString(), ts: { toDate: () => new Date(lookbackF10 - 3_600_000) } }) },
  ];
  const f10Db = {
    collection() {
      let sawOrderBy = false;
      let pageLimit = null;
      const q = {
        where() { return q; },
        orderBy() { sawOrderBy = true; return q; },
        limit(n) { pageLimit = n; return q; },
        select() { return q; },
        startAfter() { return q; },
        async get() {
          if (sawOrderBy) {
            const docs = f10Docs.slice(0, pageLimit ?? f10Docs.length);
            return { empty: docs.length === 0, docs };
          }
          return { empty: true, docs: [] };
        },
      };
      return q;
    },
  };
  const f10 = await fetchActiveOrders(f10Db, {
    includeCompleted: false,
    summaryOnly: true,
    maxDocs: 2,
    useMirror: true,
    nowMs: nowMsF10,
  });
  assert.equal(f10.orders.length, 2, 'F10: the complete in-window set is served');
  assert.equal(f10.truncated, false, 'F10: a stale sentinel must not report truncation (no banner/backoff on a complete board)');

  // D1: the fallthrough's first page must use the maxDocs-derived page size,
  // not collapse to 1 because the remaining scan budget is negative after
  // the truncated fast path read MAX_SCAN_DOCS + 1 docs. This mock respects
  // limit(n) (the first fallthrough scenario above ignores it) but forces
  // the unordered fallback by throwing the missing-index error on the
  // ordered query, so the D1 budget path is exercised on the unordered
  // branch, and a page-size collapse is visible.
  const manyOrdered = Array.from({ length: 30 }, (_, i) => ({
    id: `ord_ft_${i}`,
    data: () => ({
      orderNumber: `LU-FT-${i}`,
      status: 'Pending',
      total: 10,
      timestamp: '2026-11-24T08:00:00.000Z',
      ts: { toDate: () => new Date('2026-11-24T08:00:00.000Z') },
    }),
  }));
  const fallthroughDbLimitRespecting = {
    collection() {
      let whereField = null;
      let sawOrderBy = false;
      let pageLimit = null;
      let startedAfter = null;
      const q = {
        where(field) { whereField = field; return q; },
        orderBy() { sawOrderBy = true; return q; },
        limit(n) { pageLimit = n; return q; },
        select() { return q; },
        startAfter(doc) { startedAfter = doc; return q; },
        async get() {
          if (whereField === 'status' && sawOrderBy) {
            const err = new Error('The query requires an index');
            err.code = 9;
            throw err;
          }
          if (whereField === 'status') return { empty: false, docs: overflowDocs };
          const start = startedAfter ? manyOrdered.indexOf(startedAfter) + 1 : 0;
          const docs = manyOrdered.slice(start, start + (pageLimit ?? manyOrdered.length));
          return { empty: docs.length === 0, docs };
        },
      };
      return q;
    },
  };
  const ftPage = await fetchActiveOrders(fallthroughDbLimitRespecting, {
    includeCompleted: false,
    summaryOnly: true,
    maxDocs: 25,
    useMirror: true,
    nowMs: Date.parse('2026-11-25T00:00:00.000Z'),
  });
  assert.ok(ftPage.orders.length > 1, `fallthrough must serve a full page, got ${ftPage.orders.length}`);
  assert.equal(ftPage.orders.length, 25, 'fallthrough page serves up to maxDocs, not one ticket');
  assert.equal(ftPage.truncated, true);

  // Verify mirror `ts` filtering (7-day lookback) and `ts`-based sort order (late-paid GCash order).
  const { Timestamp } = require('firebase-admin/firestore');
  const nowMs = Date.parse('2026-11-25T12:00:00.000Z');
  const tsDb = {
    collection() {
      const q = {
        where() { return q; },
        orderBy() { return q; },
        limit() { return q; },
        select() { return q; },
        async get() {
          return {
            empty: false,
            docs: [
              {
                id: 'ord_stale_mirror',
                data: () => ({
                  orderNumber: 'LU-STALE',
                  status: 'Pending',
                  total: 99,
                  timestamp: '2026-11-10T08:00:00.000Z',
                  ts: Timestamp.fromDate(new Date('2026-11-10T08:00:00.000Z')),
                }),
              },
              {
                id: 'ord_late_paid',
                data: () => ({
                  orderNumber: 'LU-LATE',
                  status: 'Pending',
                  total: 99,
                  timestamp: '2026-11-19T08:00:00.000Z',
                  ts: Timestamp.fromDate(new Date('2026-11-25T11:00:00.000Z')),
                }),
              },
              {
                id: 'ord_normal',
                data: () => ({
                  orderNumber: 'LU-NORM',
                  status: 'Preparing',
                  total: 150,
                  timestamp: '2026-11-24T08:00:00.000Z',
                  ts: Timestamp.fromDate(new Date('2026-11-24T08:00:00.000Z')),
                }),
              },
            ],
          };
        },
      };
      return q;
    },
  };
  const tsRes = await fetchActiveOrders(tsDb, {
    includeCompleted: false,
    summaryOnly: true,
    maxDocs: 2,
    useMirror: true,
    nowMs,
  });
  assert.deepEqual(tsRes.orders.map((o) => o.id), ['ord_late_paid', 'ord_normal']);

  const mirror = kdsMirrorDoc('ord_late_paid', {
    orderId: 'LU-LATE',
    timestamp: '2026-11-01T08:00:00.000Z',
    paidAt: '2026-11-24T10:00:00.000Z',
    paymentMethod: 'GCash',
    paymentStatus: 'PAID',
    status: 'Pending',
    totalAmount: 99,
    items: [],
  });
  assert.equal(mirror.ts.toDate().toISOString(), '2026-11-24T10:00:00.000Z');

  // P1 (undeployed-index window): when the (status, ts) composite index is
  // not live yet, the ordered fast path fails with a missing-index error
  // and the callable must degrade to the pre-index unordered fast path,
  // which serves the full active window exactly as before.
  const fallbackDb = {
    collection() {
      let sawOrderBy = false;
      const q = {
        where() { return q; },
        orderBy() { sawOrderBy = true; return q; },
        limit() { return q; },
        select() { return q; },
        async get() {
          if (sawOrderBy) {
            const err = new Error('The query requires an index');
            err.code = 9;
            throw err;
          }
          return {
            empty: false,
            docs: [
              {
                id: 'ord_fallback_old',
                data: () => ({
                  orderNumber: 'LU-FB-1', status: 'Pending', total: 50,
                  timestamp: '2026-11-24T08:00:00.000Z',
                }),
              },
              {
                id: 'ord_fallback_new',
                data: () => ({
                  orderNumber: 'LU-FB-2', status: 'Preparing', total: 90,
                  timestamp: '2026-11-24T12:00:00.000Z',
                }),
              },
            ],
          };
        },
      };
      return q;
    },
  };
  const fbRes = await fetchActiveOrders(fallbackDb, {
    includeCompleted: false,
    summaryOnly: true,
    maxDocs: 10,
    useMirror: true,
    nowMs,
  });
  assert.deepEqual(fbRes.orders.map((o) => o.id), ['ord_fallback_new', 'ord_fallback_old']);
  assert.equal(fbRes.truncated, false);
});

test('KDS missing-index verdict is cached per db: the second call within the TTL skips the doomed ordered attempt', async () => {
  resetKdsIndexMissingCache();
  const nowMs = Date.parse('2026-11-25T12:00:00.000Z');
  let orderedAttempts = 0;
  let unorderedAttempts = 0;
  const fakeDb = {
    collection() {
      let sawOrderBy = false;
      const q = {
        where() { return q; },
        orderBy() { sawOrderBy = true; return q; },
        limit() { return q; },
        select() { return q; },
        async get() {
          if (sawOrderBy) {
            orderedAttempts += 1;
            const err = new Error('The query requires an index');
            err.code = 9;
            throw err;
          }
          unorderedAttempts += 1;
          return {
            empty: false,
            docs: [
              {
                id: 'ord_cache_1',
                data: () => ({
                  orderNumber: 'LU-CACHE-1', status: 'Pending', total: 50,
                  timestamp: '2026-11-25T11:00:00.000Z',
                }),
              },
            ],
          };
        },
      };
      return q;
    },
  };
  const opts = { includeCompleted: false, summaryOnly: true, maxDocs: 10, useMirror: true, nowMs };
  const first = await fetchActiveOrders(fakeDb, opts);
  assert.deepEqual(first.orders.map((o) => o.id), ['ord_cache_1']);
  // First call: one doomed ordered attempt, then the unordered fallback.
  assert.equal(orderedAttempts, 1);
  assert.equal(unorderedAttempts, 1);
  const second = await fetchActiveOrders(fakeDb, opts);
  assert.deepEqual(second.orders.map((o) => o.id), ['ord_cache_1']);
  // Second call within the TTL: no new ordered attempt — the verdict is cached.
  assert.equal(orderedAttempts, 1, 'ordered query attempted again despite the cached missing-index verdict');
  assert.equal(unorderedAttempts, 2);
  resetKdsIndexMissingCache();
});

test('B7: isStaleUnpaidOrder matches both AWAITING_PAYMENT and PAYMENT_FAILED past 24h', () => {
  const now = Date.parse('2026-11-25T12:00:00.000Z');
  const oldIso = new Date(now - STALE_UNPAID_AGE_MS - 1000).toISOString();
  const freshIso = new Date(now - 60_000).toISOString();
  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', timestamp: oldIso }, now), true);
  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'PAYMENT_FAILED', timestamp: oldIso }, now), true);
  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'PAYMENT_FAILED', timestamp: freshIso }, now), false);
  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'PAID', timestamp: oldIso }, now), false);
  // A fresh checkout session re-opens the payment window even on an old order.
  assert.equal(
    isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', timestamp: oldIso, checkoutCreatedAt: now - 5 * 60_000 }, now),
    false,
  );
  assert.equal(
    isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', timestamp: oldIso, checkoutCreatedAt: now - STALE_UNPAID_AGE_MS - 1000 }, now),
    true,
  );
  // A missing/invalid timestamp falls back to the checkout session age
  // instead of never expiring (the epoch fallback used to bail out early).
  assert.equal(
    isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', timestamp: 'invalid', checkoutCreatedAt: now - STALE_UNPAID_AGE_MS - 1000 }, now),
    true,
  );
  assert.equal(
    isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', checkoutCreatedAt: now - STALE_UNPAID_AGE_MS - 1000 }, now),
    true,
  );
  assert.equal(
    isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', timestamp: 'invalid', checkoutCreatedAt: now - 60_000 }, now),
    false,
  );
  assert.equal(
    isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', timestamp: 'invalid' }, now),
    false,
    'both timestamps unusable still never expires early',
  );
});

test('B5: validateAndPriceItems resolves custom items even when named like a retired legacy MENU_PRICES entry', () => {
  const customItem = {
    id: 'custom_flan_1',
    name: 'Leche Flan',
    description: 'Special batch',
    price: 55,
    sectionId: 'desserts',
    createdAt: '2026-11-24T00:00:00.000Z',
    updatedAt: '2026-11-24T00:00:00.000Z',
  };
  const priced = validateAndPriceItems(
    [{ menuItemId: 'custom_flan_1', name: 'Leche Flan', variant: '', price: 55, quantity: 2 }],
    {
      overridesByName: { 'Leche Flan': { outOfStock: true } },
      customItemsById: { custom_flan_1: customItem },
      customItemsByName: { 'Leche Flan': customItem },
      rejectOutOfStock: true,
    },
  );
  assert.equal(priced.total, 110);
  assert.equal(priced.items[0].price, 55);
});

test('C3: loadMenuConfig caches within TTL and invalidateMenuConfigCache forces a fresh read', async () => {
  let reads = 0;
  const fakeDb = {
    collection() {
      return {
        doc(id) {
          return {
            async get() {
              if (id !== 'menuPublic') throw new Error(`unexpected doc read: ${id}`);
              reads += 1;
              return { exists: true, data: () => ({ items: {}, customItems: {} }) };
            },
          };
        },
      };
    },
  };
  await loadMenuConfig(fakeDb, 1000);
  await loadMenuConfig(fakeDb, 5000);
  assert.equal(reads, 1);
  invalidateMenuConfigCache(fakeDb);
  await loadMenuConfig(fakeDb, 6000);
  assert.equal(reads, 2);
});

test('loadMenuConfig single-flights concurrent cold reads onto one Firestore fetch', async () => {
  let reads = 0;
  const fakeDb = {
    collection() {
      return {
        doc(id) {
          return {
            async get() {
              if (id !== 'menuPublic') throw new Error(`unexpected doc read: ${id}`);
              reads += 1;
              await new Promise((resolve) => setTimeout(resolve, 5));
              return { exists: true, data: () => ({ items: {}, customItems: {} }) };
            },
          };
        },
      };
    },
  };
  const [a, b, c] = await Promise.all([
    loadMenuConfig(fakeDb, 1000),
    loadMenuConfig(fakeDb, 1000),
    loadMenuConfig(fakeDb, 1000),
  ]);
  assert.equal(reads, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
});

test('order total ceiling rejects totals above MAX_ORDER_TOTAL and accepts the boundary', () => {
  assert.doesNotThrow(() => assertOrderTotalWithinCeiling(MAX_ORDER_TOTAL));
  assert.throws(
    () => assertOrderTotalWithinCeiling(MAX_ORDER_TOTAL + 1),
    (err) => err && err.code === 'invalid-argument',
  );
});

test('runDailySalesReport aggregates before claiming, so an aggregate failure writes no lease', async () => {
  const { runDailySalesReport } = require('../lib/reporting/daily_report');
  let guardWrites = 0;
  let transactions = 0;
  const fakeDb = {
    collection() {
      return {
        doc(id) {
          return {
            id,
            async set() { guardWrites += 1; },
          };
        },
      };
    },
    async runTransaction() { transactions += 1; },
  };
  await assert.rejects(
    () => runDailySalesReport('2026-11-23', {
      db: fakeDb,
      aggregate: async () => { throw new Error('aggregation exploded'); },
    }),
    /aggregation exploded/,
  );
  assert.equal(transactions, 0);
  assert.equal(guardWrites, 0);
});

test('runDailySalesReport treats the fallback scan-cap failure as non-retryable (audit M3)', async () => {
  const { runDailySalesReport } = require('../lib/reporting/daily_report');
  const { HttpsError } = require('firebase-functions/v2/https');
  let guardWrites = 0;
  const fakeDb = {
    collection() {
      return { doc(id) { return { id, async set() { guardWrites += 1; } }; } };
    },
    async runTransaction() { throw new Error('must not claim on scan-cap failure'); },
  };
  // The pre-backfill fallback scan throws failed-precondition past its page
  // cap. Retrying (retryCount: 5) re-scans up to 20k docs six times for zero
  // report, so the runner must return skipped without throwing and without
  // writing any lease. R-2: it must also send staff a visible ops warning —
  // a silent no-report day reads as a quiet day.
  const { setBot } = require('../lib/telegram_api');
  const { telegramChatIds } = require('../lib/secrets');
  const origChatIds = telegramChatIds.value;
  telegramChatIds.value = () => 'chatA';
  const sentTexts = [];
  setBot({
    sendMessage: async (chatId, text) => {
      sentTexts.push({ chatId, text });
      return { message_id: 1, chat: { id: chatId } };
    },
  });
  try {
    const res = await runDailySalesReport('2026-11-23', {
      db: fakeDb,
      aggregate: async () => {
        throw new HttpsError('failed-precondition', 'Order history exceeds fallback scan limit. Run backfill-derived-views to enable dailyStats.');
      },
    });
    assert.deepEqual(res, { sent: false, skipped: true });
    assert.ok(sentTexts.length >= 1, 'ops warning must reach staff Telegram chats');
    assert.match(sentTexts[0].text, /Could not run: order history exceeds the fallback scan limit/);
  } finally {
    setBot(null);
    telegramChatIds.value = origChatIds;
  }
  assert.equal(guardWrites, 0);
});

test('B-01: createCheckoutSession amount guard rejects a stale client amount before any session exists', () => {
  const requestFor = (amount) => ({ data: { amount, orderId: 'LU-1', orderDocId: 'ord_1' } });
  assert.doesNotThrow(() => assertClientAmountMatchesServer(requestFor(120), 120));
  assert.throws(
    () => assertClientAmountMatchesServer(requestFor(99), 120),
    (err) => err && err.code === 'failed-precondition' && /Menu prices changed/.test(err.message),
  );
  assert.throws(
    () => assertClientAmountMatchesServer(requestFor(150), 120),
    (err) => err && err.code === 'failed-precondition',
  );
});

test('R-06: window-scoped refunds never decrement a rolled-over window', async () => {
  const { releaseWindowSlot, releaseWindowSlotIfCurrent } = require('../lib/util/security');
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  const writes = [];
  let stored = null;
  try {
    firestoreMod.getFirestore = () => ({
      collection: () => ({
        doc: () => ({
          async get() { return stored ? { exists: true, data: () => ({ ...stored }) } : { exists: false, data: () => undefined }; },
        }),
      }),
      async runTransaction(fn) {
        return fn({
          get: async (ref) => ({ exists: !!stored, data: () => stored ? { ...stored } : undefined }),
          set: (_ref, patch) => { writes.push(patch); stored = { ...stored, ...patch }; },
          delete: () => { writes.push({ __deleted: true }); stored = null; },
        });
      },
    });
    const staleWindow = Date.now() - 20 * 60 * 1000;
    stored = { count: 3, windowStart: staleWindow };
    await releaseWindowSlot('k', 5 * 60 * 1000, staleWindow);
    assert.equal(writes.length, 0, 'placeOrder refund must skip a rolled-over window');
    const liveWindow = Date.now();
    stored = { count: 3, windowStart: liveWindow };
    await releaseWindowSlot('k', 5 * 60 * 1000, liveWindow);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].count, 2, 'live-window refund decrements by one');
    writes.length = 0;
    // Regression (audit P2): a success refunds exactly its own reservation,
    // so the count drops by exactly one even above the old ceiling of 5 —
    // sealing the ratchet where every success past 5 failures netted +1.
    const busyWindow = Date.now();
    stored = { count: 8, windowStart: busyWindow };
    await releaseWindowSlotIfCurrent('k', 15 * 60 * 1000, busyWindow);
    assert.equal(writes.length, 1, 'success above the old ceiling refunds its own slot');
    assert.equal(writes[0].count, 7, '8 charged - 1 refunded = 7; earlier failures stay counted');
    writes.length = 0;
    // Generation check: a slot charged in window A must not refund into the
    // fresh window B just because B is still live (rollover between reserve
    // and success) — the age check alone cannot tell them apart.
    const windowA = Date.now() - 60 * 1000;
    const windowB = Date.now();
    stored = { count: 3, windowStart: windowB };
    await releaseWindowSlot('k', 5 * 60 * 1000, windowA);
    assert.equal(writes.length, 0, 'stale-generation refund must not decrement the fresh window');
    await releaseWindowSlot('k', 5 * 60 * 1000, windowB);
    assert.equal(writes.length, 1, 'same-generation refund still lands');
    assert.equal(writes[0].count, 2, 'live-window refund decrements by one');
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('sendOrderNotification requires a staff session (no public doc-id + number proof)', async () => {
  const { sendOrderNotification } = require('../lib/orders/send_notification');
  const data = { orderDocId: 'ord_retry_1', orderNumber: 'LU-261208-120000-ABCDEF' };
  await assert.rejects(
    () => sendOrderNotification.run({ data }),
    (err) => err && err.code === 'unauthenticated',
  );
  await assert.rejects(
    () => sendOrderNotification.run({ data, auth: { uid: 'customer_1', token: { role: 'customer' } } }),
    (err) => err && err.code === 'permission-denied',
  );
});

test('B4 + C6: pinIndexDocId produces deterministic SHA-256 ids', () => {
  const a = pinIndexDocId('1234');
  const b = pinIndexDocId('1234');
  const c = pinIndexDocId('5678');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{64}$/);
});

test('peppered pinIndexDocId differs from the legacy unsalted id and is deterministic', () => {
  const legacy = pinIndexDocId('123456');
  const peppered = pinIndexDocId('123456', 'test-pepper');
  assert.notEqual(peppered, legacy);
  assert.equal(peppered, pinIndexDocId('123456', 'test-pepper'));
  assert.notEqual(peppered, pinIndexDocId('123456', 'other-pepper'));
  assert.match(peppered, /^[0-9a-f]{64}$/);
  assert.equal(staffPinPepperFromEnv({ STAFF_PIN_PEPPER: '  spaced  ' }), 'spaced');
  assert.equal(staffPinPepperFromEnv({ STAFF_PIN_PEPPER: '   ' }), undefined);
  assert.equal(staffPinPepperFromEnv({}), undefined);
});

test('server-priced GCash orders carrying manual fees pass the persisted-total check', () => {
  const { items, total } = validateAndPriceItems(
    [{ name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 2 }],
    { trustServerPricedItems: true },
  );
  assert.equal(items.length, 1);
  assert.equal(total, 120);
  const orderData = { fees: [{ label: 'Delivery fee', amount: 40 }], totalAmount: 160 };
  // Persisted total is food + fees; the PayMongo amount stays food-only (120).
  assert.equal(expectedPersistedOrderTotal(total, orderData), 160);
  assert.equal(expectedPersistedOrderTotal(total, { totalAmount: 120 }), 120);
});

test('D5: evaluateProdConfigHealth flags drift and passes healthy prod reports', () => {
  const healthySecrets = [
    { name: 'TELEGRAM_TOKEN', enabledVersions: ['1'] },
    { name: 'TELEGRAM_CHAT_ID', enabledVersions: ['1'] },
    { name: 'PAYMONGO_SECRET_KEY', enabledVersions: ['1'] },
    { name: 'PAYMONGO_WEBHOOK_SECRET', enabledVersions: ['1'] },
    { name: 'GOOGLE_MAPS_API_KEY', enabledVersions: ['1'] },
  ];
  const healthy = evaluateProdConfigHealth({
    firestoreRules: { matchesRepoFirestoreRules: true },
    staffAuthSigning: { hasTokenCreatorRole: true },
    firebaseAuth: { initialized: true },
    firebaseWebApiKey: { allowsCanonicalHosts: true, missingRequiredReferrers: [] },
    secretManager: healthySecrets,
  });
  assert.equal(healthy.ok, true);
  assert.deepEqual(healthy.issues, []);

  const broken = evaluateProdConfigHealth({
    firestoreRules: { matchesRepoFirestoreRules: false },
    staffAuthSigning: { hasTokenCreatorRole: false },
    firebaseAuth: { initialized: false },
    firebaseWebApiKey: { allowsCanonicalHosts: false, missingRequiredReferrers: ['lunabitesanddelights.web.app/*'] },
    secretManager: healthySecrets,
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.issues.length, 4);
});

test('REL-02: recordPaymentException stamps expireAt for TTL collection', async () => {
  const { Timestamp } = require('firebase-admin/firestore');
  const { PAYMENT_EXCEPTION_TTL_MS } = require('../lib/payments/paymongo');
  const writes = [];
  const fakeDb = {
    collection() {
      return {
        doc() {
          return {
            async get() { return { exists: false, data: () => undefined }; },
            async set(payload) { writes.push(payload); },
          };
        },
      };
    },
  };
  const before = Date.now();
  await recordPaymentException(fakeDb, {
    sessionId: 'cs_ttl',
    reason: 'amount_mismatch',
    source: 'webhook',
  });
  assert.equal(writes.length, 1);
  assert.ok(writes[0].expireAt instanceof Timestamp, 'exception doc carries a TTL timestamp');
  const delta = writes[0].expireAt.toMillis() - before;
  assert.ok(delta > 0 && delta <= PAYMENT_EXCEPTION_TTL_MS + 5000, 'expireAt is within the TTL window');
});

test('recordPaymentException runs read-modify-write in a transaction when available', async () => {
  const writes = [];
  let txUsed = false;
  const fakeDb = {
    collection(col) {
      return { doc: (id) => ({ id: `${col}/${id}` }) };
    },
    async runTransaction(fn) {
      txUsed = true;
      return fn({
        get: async () => ({ exists: true, data: () => ({ status: 'RESOLVED' }) }),
        set: (ref, payload, opts) => { writes.push({ ref, payload, opts }); },
      });
    },
  };
  await recordPaymentException(fakeDb, { sessionId: 'cs_tx', reason: 'amount_mismatch', source: 'webhook' });
  assert.equal(txUsed, true, 'a db with runTransaction must take the transactional path');
  assert.equal(writes.length, 1);
  assert.equal('status' in writes[0].payload, false, 'transactional read sees RESOLVED and must not reopen it');
  assert.deepEqual(writes[0].opts, { merge: true });
});

test('recordPaymentException always stamps a status on the non-transactional path (audit P-2)', async () => {
  // The fake path previously wrote NO status when the prior read failed, so
  // every such row kept the OPEN count's bounded missing-status scan alive.
  // The writer must now retry the read once and always commit a row carrying
  // a status: RESOLVED preserved when the retry sees it, OPEN otherwise.
  const makeFakeDb = (readImpl, writes) => ({
    collection(col) {
      return {
        doc: (id) => ({
          id: `${col}/${id}`,
          get: readImpl,
          set: async (payload, opts) => { writes.push({ payload, opts }); },
        }),
      };
    },
  });
  // (a) Read fails once, retry sees RESOLVED → status stays absent (terminal,
  // never resurrected) and the write still happens exactly once.
  {
    const writes = [];
    let calls = 0;
    const fakeDb = makeFakeDb(async () => {
      calls += 1;
      if (calls === 1) throw new Error('transient read failure');
      return { exists: true, data: () => ({ status: 'RESOLVED' }) };
    }, writes);
    await recordPaymentException(fakeDb, { sessionId: 'cs_retry_resolved', reason: 'amount_mismatch', source: 'webhook' });
    assert.equal(calls, 2, 'a failed read retries once');
    assert.equal(writes.length, 1);
    assert.equal('status' in writes[0].payload, false, 'a RESOLVED seen on retry is never reopened');
  }
  // (b) Read fails twice (unreadable fake) → the row is still stamped OPEN.
  {
    const writes = [];
    const fakeDb = makeFakeDb(async () => { throw new Error('read unavailable'); }, writes);
    await recordPaymentException(fakeDb, { sessionId: 'cs_retry_unreadable', reason: 'amount_mismatch', source: 'webhook' });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].payload.status, 'OPEN', 'an unreadable row is stamped OPEN, never left status-less');
  }
  // (c) Read succeeds with OPEN → stamped OPEN (unchanged behavior).
  {
    const writes = [];
    const fakeDb = makeFakeDb(async () => ({ exists: true, data: () => ({ status: 'OPEN' }) }), writes);
    await recordPaymentException(fakeDb, { sessionId: 'cs_retry_open', reason: 'amount_mismatch', source: 'webhook' });
    assert.equal(writes[0].payload.status, 'OPEN');
  }
});

test('lifetime report fails loud past the bounded daily-stats scan instead of truncating silently', () => {
  const { ensureLifetimeReportNotTruncated } = require('../lib/reporting/lifetime_report');
  ensureLifetimeReportNotTruncated(3650);
  assert.throws(
    () => ensureLifetimeReportNotTruncated(3651),
    (err) => err.code === 'failed-precondition' && /Narrow the date range/.test(err.message),
  );
});

test('REL-03: backfill --apply aborts when an order changes during the scan', async () => {
  const { backfill } = require('../scripts/backfill-derived-views');
  const { Timestamp } = require('firebase-admin/firestore');
  const makeDoc = (id, ms) => ({
    id,
    updateTime: Timestamp.fromMillis(ms),
    data: () => ({}),
    get: () => undefined,
    ref: {},
  });
  // First scan pass sees o2@2000; the pre-write rescan sees a late payment
  // touch o2@9999. The stale whole-day rewrite must be refused.
  const passes = [
    [makeDoc('o1', 1000), makeDoc('o2', 2000)],
    [makeDoc('o1', 1000), makeDoc('o2', 9999)],
  ];
  let getCalls = 0;
  let writerSets = 0;
  const ordersQuery = () => {
    const q = {
      orderBy: () => q,
      select: () => q,
      limit: () => q,
      startAfter: () => q,
      get: async () => {
        const docs = passes[Math.min(getCalls++, passes.length - 1)];
        return { empty: false, docs, size: docs.length };
      },
    };
    return q;
  };
  const db = {
    collection(name) {
      if (name === 'orders') return { orderBy: () => ordersQuery() };
      if (name === 'dailyStats') {
        const dq = { orderBy: () => dq, limit: () => dq, startAfter: () => dq, get: async () => ({ empty: true, docs: [], size: 0 }) };
        return { orderBy: () => dq, doc: (id) => ({ id }) };
      }
      return {};
    },
    bulkWriter: () => ({
      set: () => { writerSets += 1; },
      delete: () => {},
      close: async () => {},
    }),
    doc: () => ({ set: async () => {} }),
  };
  await assert.rejects(
    backfill(db, { apply: true, log: () => {} }),
    /orders changed during the backfill scan/,
  );
  assert.equal(writerSets, 0, 'nothing is written when the scan went stale');
});

test('REL-03b: backfill rescans after write-window drift and marks stats_meta only on a clean fingerprint', async () => {
  const { backfill } = require('../scripts/backfill-derived-views');
  const { Timestamp } = require('firebase-admin/firestore');
  // A drift-free, countable order so the retry actually rewrites a day doc.
  const orderData = {
    status: 'Completed',
    paymentMethod: 'Cash',
    items: [{ name: 'Luna Wrap', quantity: 1, price: 99 }],
    total: 99,
    timestamp: Timestamp.fromMillis(1_700_000_000_000),
  };
  const makeDoc = (id, ms) => ({
    id,
    updateTime: Timestamp.fromMillis(ms),
    data: () => ({ ...orderData }),
    get: (field) => (field === 'timestamp' ? orderData.timestamp : undefined),
    ref: {},
  });
  // Attempt 1: scan + pre-write fingerprint agree (o2@2000); an order lands
  // during the bulk write (o2@9999 on the post-write fingerprint). The
  // script rescans and rewrites (attempt 2 reads o2@9999 three times,
  // clamped) and marks stats_meta only after the clean fingerprint — the
  // old throw-on-drift behavior left stale views written with no marker.
  const passes = [
    [makeDoc('o1', 1000), makeDoc('o2', 2000)],
    [makeDoc('o1', 1000), makeDoc('o2', 2000)],
    [makeDoc('o1', 1000), makeDoc('o2', 9999)],
  ];
  let getCalls = 0;
  let writerSets = 0;
  let metaWrites = 0;
  const ordersQuery = () => {
    const q = {
      orderBy: () => q,
      select: () => q,
      limit: () => q,
      startAfter: () => q,
      get: async () => {
        const docs = passes[Math.min(getCalls++, passes.length - 1)];
        return { empty: false, docs, size: docs.length };
      },
    };
    return q;
  };
  const db = {
    collection(name) {
      if (name === 'orders') return { orderBy: () => ordersQuery() };
      if (name === 'dailyStats') {
        const dq = { orderBy: () => dq, limit: () => dq, startAfter: () => dq, get: async () => ({ empty: true, docs: [], size: 0 }) };
        return { orderBy: () => dq, doc: (id) => ({ id }) };
      }
      return { doc: (id) => ({ id }) };
    },
    bulkWriter: () => ({
      set: () => { writerSets += 1; },
      delete: () => {},
      close: async () => {},
    }),
    doc: () => ({ set: async () => { metaWrites += 1; } }),
  };
  const summary = await backfill(db, { apply: true, log: () => {} });
  assert.equal(summary.ordersRead, 2, 'the retry rescans the drifted order set');
  assert.equal(writerSets >= 2, true, 'both attempts write derived views (dailyStats day + kds mirror)');
  assert.equal(metaWrites, 1, 'stats_meta is marked only after a clean post-write fingerprint');
});

test('REL-03d: backfill still refuses to mark stats_meta after bounded retries exhausted', async () => {
  const { backfill } = require('../scripts/backfill-derived-views');
  const { Timestamp } = require('firebase-admin/firestore');
  // Every pass drifts: the post-write fingerprint never matches the scan,
  // so the bounded retry (3 attempts) exhausts and the script still refuses
  // to mark stats_meta instead of looping forever or going silent.
  const orderData = {
    status: 'Completed',
    paymentMethod: 'Cash',
    items: [{ name: 'Luna Wrap', quantity: 1, price: 99 }],
    total: 99,
    timestamp: Timestamp.fromMillis(1_700_000_000_000),
  };
  let driftMs = 2000;
  const makeDoc = (id, ms) => ({
    id,
    updateTime: Timestamp.fromMillis(ms),
    data: () => ({ ...orderData }),
    get: (field) => (field === 'timestamp' ? orderData.timestamp : undefined),
    ref: {},
  });
  let getCalls = 0;
  let metaWrites = 0;
  const ordersQuery = () => {
    const q = {
      orderBy: () => q,
      select: () => q,
      limit: () => q,
      startAfter: () => q,
      get: async () => {
        // Scan and pre-write passes read the current stamp; the post-write
        // pass bumps it BEFORE building its docs, so drift is detected on
        // every attempt.
        const call = getCalls++;
        if (call % 3 === 2) driftMs += 1000;
        const docs = [makeDoc('o1', 1000), makeDoc('o2', driftMs)];
        return { empty: false, docs, size: docs.length };
      },
    };
    return q;
  };
  const db = {
    collection(name) {
      if (name === 'orders') return { orderBy: () => ordersQuery() };
      if (name === 'dailyStats') {
        const dq = { orderBy: () => dq, limit: () => dq, startAfter: () => dq, get: async () => ({ empty: true, docs: [], size: 0 }) };
        return { orderBy: () => dq, doc: (id) => ({ id }) };
      }
      return { doc: (id) => ({ id }) };
    },
    bulkWriter: () => ({ set: () => {}, delete: () => {}, close: async () => {} }),
    doc: () => ({ set: async () => { metaWrites += 1; } }),
  };
  await assert.rejects(
    backfill(db, { apply: true, log: () => {} }),
    /orders kept changing during the backfill writes after 3 attempts/,
  );
  assert.equal(metaWrites, 0, 'stats_meta must not be marked when every retry raced a new order');
  assert.equal(getCalls, 9, 'exactly 3 attempts x (scan + pre-write + post-write) order reads');
});

// ---------------------------------------------------------------------------
// M1: a staff rename/delete of a custom item between an order's commit and
// the shopper's retry must not defeat idempotent dedupe (duplicate order).
// ---------------------------------------------------------------------------
test('M1: custom-item rename still dedupes via menuItemId (id-keyed identity + cart)', () => {
  const storedDoc = {
    entryType: 'Kiosk',
    type: 'Pickup',
    paymentMethod: 'Cash',
    lat: null,
    lng: null,
    items: [
      { name: 'Old Name', variant: '', price: 100, quantity: 1, menuItemId: 'custom_abcd' },
      { name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 1 },
    ],
    fees: [],
  };
  const renamedInput = {
    entryType: 'Kiosk', type: 'Pickup', paymentMethod: 'Cash',
    customerName: 'Ana', customerPhone: '09171234567', customerAddress: 'Pickup',
    lat: null, lng: null,
    items: [
      { name: 'New Name', variant: '', price: 100, quantity: 1, menuItemId: 'custom_abcd' },
      { name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 1 },
    ],
    fees: [],
  };
  // Sanity: the name-keyed identity hash genuinely changes after the rename
  // (the raw client payload keys by the *new* name) — without id-keying the
  // retry would miss both the stored `idempotencyHash` and identity…
  assert.notEqual(
    orderIdentityFingerprint(renamedInput),
    orderIdentityFingerprint({ ...renamedInput, items: storedDoc.items }),
  );
  // …which is exactly why the id-keyed variants exist and match below.
  assert.equal(
    orderIdentityIdFingerprint(renamedInput),
    orderIdentityIdFingerprint({ ...renamedInput, items: storedDoc.items }),
  );
  // …but the id-keyed identity (and id-keyed cart fingerprint) still match.
  assert.equal(
    matchesIdempotentOrder(storedDoc, 'deadbeef', 'cafef00d', 'Kiosk',
      orderIdentityFingerprint(renamedInput), orderCartFingerprint(renamedInput),
      orderIdentityIdFingerprint(renamedInput), renamedInput.items, 'Cash'),
    true,
  );
});

test('M1: deleted custom item (cart subset) dedupes; quantity/cart changes still conflict', () => {
  const storedDoc = {
    entryType: 'Kiosk', type: 'Pickup', paymentMethod: 'Cash', lat: null, lng: null,
    items: [
      { name: 'Gone Soon', variant: '', price: 50, quantity: 2, menuItemId: 'custom_gone' },
      { name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 1 },
    ],
    fees: [],
  };
  const subsetInput = {
    entryType: 'Kiosk', type: 'Pickup', paymentMethod: 'Cash',
    customerName: 'Ana', customerPhone: '09171234567', customerAddress: 'Pickup',
    lat: null, lng: null,
    items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 1 }],
    fees: [],
  };
  // Cart sync dropped the deleted line: resubmit dedupes to the stored order.
  assert.equal(
    matchesIdempotentOrder(storedDoc, 'x', 'y', 'Kiosk',
      orderIdentityFingerprint(subsetInput), orderCartFingerprint(subsetInput),
      orderIdentityIdFingerprint(subsetInput), subsetInput.items, 'Cash'),
    true,
  );
  // Quantity change against the stored order still conflicts…
  const qtyChanged = { ...subsetInput, items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 2 }] };
  assert.equal(
    matchesIdempotentOrder(storedDoc, 'x', 'y', 'Kiosk',
      orderIdentityFingerprint(qtyChanged), orderCartFingerprint(qtyChanged),
      orderIdentityIdFingerprint(qtyChanged), qtyChanged.items, 'Cash'),
    false,
  );
  // …a Cash→GCash switch under the same key still conflicts…
  assert.equal(
    matchesIdempotentOrder(storedDoc, 'x', 'y', 'Kiosk',
      orderIdentityFingerprint(subsetInput), orderCartFingerprint(subsetInput),
      orderIdentityIdFingerprint(subsetInput), subsetInput.items, 'GCash'),
    false,
  );
  // …and a genuinely different item still conflicts.
  const otherItem = { ...subsetInput, items: [{ name: 'Burger', variant: '', price: 90, quantity: 1 }] };
  assert.equal(
    matchesIdempotentOrder(storedDoc, 'x', 'y', 'Kiosk',
      orderIdentityFingerprint(otherItem), orderCartFingerprint(otherItem),
      orderIdentityIdFingerprint(otherItem), otherItem.items, 'Cash'),
    false,
  );
});

test('M1: full-payload hash stays name-keyed (byte-compatible with stored idempotencyHash)', () => {
  const input = {
    entryType: 'Kiosk', type: 'Pickup', paymentMethod: 'Cash',
    customerName: 'Ana', customerPhone: '09171234567', customerAddress: 'Pickup',
    lat: null, lng: null,
    items: [{ name: 'New Name', variant: '', price: 100, quantity: 1, menuItemId: 'custom_abcd' }],
    fees: [],
  };
  assert.equal(orderPayloadFingerprint(input), orderPayloadFingerprint({ ...input, items: [{ name: 'New Name', variant: '', price: 100, quantity: 1 }] }));
  // Legacy orders (no menuItemId anywhere) still dedupe by name.
  const legacyDoc = {
    entryType: 'Kiosk', type: 'Pickup', paymentMethod: 'Cash', lat: null, lng: null,
    items: [{ name: 'Legacy Meal', variant: '', price: 80, quantity: 1 }], fees: [],
  };
  const legacyInput = { ...input, items: [{ name: 'Legacy Meal', variant: '', price: 80, quantity: 1 }] };
  assert.equal(
    matchesIdempotentOrder(legacyDoc, 'z', 'w', 'Kiosk',
      orderIdentityFingerprint(legacyInput), orderCartFingerprint(legacyInput),
      orderIdentityIdFingerprint(legacyInput), legacyInput.items, 'Cash'),
    true,
  );
  void legacyOrderPayloadFingerprint;
});

test('L2: terminal orders are never stale-unpaid (no Completed + PAYMENT_EXPIRED combo)', () => {
  const now = Date.parse('2026-06-01T12:00:00Z');
  const oldIso = new Date(now - STALE_UNPAID_AGE_MS - 1000).toISOString();
  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', status: 'Completed', timestamp: oldIso }, now), false);
  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'PAYMENT_FAILED', status: 'Cancelled', timestamp: oldIso }, now), false);
  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', status: 'Pending', timestamp: oldIso }, now), true);
});

test('M2 fallback: sweep persists a rotating cursor and resumes from it next run when the index is missing', async () => {
  // The (paymentStatus, timestamp) composite is live in production (verified
  // 2026-12-11), so the cursor rotation now only runs as the missing-index
  // fallback (R-2). Force that path by failing the oldest-first attempt with
  // FAILED_PRECONDITION the way Firestore would without the index.
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const oldIso = new Date(now - day - 1000).toISOString();
  const mkDoc = (id) => ({
    id,
    data: () => ({ paymentStatus: 'AWAITING_PAYMENT', status: 'Pending', timestamp: oldIso }),
    ref: { id },
  });
  const allDocs = Array.from({ length: 5 }, (_, i) => mkDoc(`ord_${i}`));
  const state = new Map();
  const orderBys = [];
  const orderQ = {
    where: () => orderQ,
    limit: () => orderQ,
    // Oldest-first (`timestamp`) fails without the composite; the fallback
    // then applies the explicit doc-ID order the bare-string cursor needs
    // (D3). Record both so the resume assertion proves the code path.
    orderBy: (field) => {
      const path = field?.fieldPath ?? field;
      orderBys.push(path);
      if (path === 'timestamp') {
        const err = new Error('The query requires an index.');
        err.code = 9;
        throw err;
      }
      orderQ._orderedBy = field;
      return orderQ;
    },
    startAfter: (cursor) => {
      const fromId = typeof cursor === 'string' ? cursor : cursor.id;
      orderQ._after = fromId;
      return orderQ;
    },
    get: async () => {
      const after = orderQ._after;
      const docs = allDocs.filter((d) => !after || d.id > after).slice(0, 2);
      return { empty: docs.length === 0, docs };
    },
    _after: null,
    _orderedBy: null,
  };
  const db = {
    collection: (name) => {
      if (name === 'orders') return { where: () => orderQ };
      return {
        doc: () => ({
          get: async () => ({ exists: state.has('cursor'), data: () => state.get('cursor') }),
          set: async (data) => state.set('cursor', data),
          delete: async () => state.delete('cursor'),
        }),
      };
    },
    runTransaction: async (fn) => fn({
      get: async (ref) => ({ exists: true, data: () => allDocs.find((d) => d.id === ref.id).data() }),
      update: () => {},
    }),
  };
  // Run 1 scans ord_0..ord_1 and stops at the page cap.
  orderQ._after = null;
  const run1 = await sweepStaleUnpaidOrders(db, { nowMs: now, batchLimit: 2, maxPages: 1, concurrency: 1 });
  assert.equal(run1.expired, 2);
  assert.equal(state.get('cursor')?.lastDocId, 'ord_1', 'fallback cursor persisted at the last scanned doc');
  // Run 2 resumes after ord_1 instead of restarting at ord_0 — via the
  // explicit documentId order the string-cursor branch must apply (D3).
  orderQ._orderedBy = null;
  const run2 = await sweepStaleUnpaidOrders(db, { nowMs: now, batchLimit: 2, maxPages: 1, concurrency: 1 });
  assert.equal(orderQ._orderedBy?.segments?.[0] ?? orderQ._orderedBy?.fieldPath ?? orderQ._orderedBy, '__name__');
  assert.equal(orderQ._after, 'ord_1');
  assert.equal(run2.expired, 2);
  assert.equal(state.get('cursor')?.lastDocId, 'ord_3');
  assert.ok(orderBys.includes('timestamp'), 'oldest-first attempted before each fallback');
});

test('M2 wrap (fallback): a resumed run ending on a partial page clears the cursor so the next run wraps', async () => {
  // Regression (audit P2): run 1 stops on the page cap and persists the
  // cursor at ord_1. Run 2 resumes and hits the partial tail page
  // (ord_2..ord_3 of a 4-doc backlog, page < limit) — the sweep must delete
  // the cursor so run 3 starts back at ord_0 instead of rescanning the tail
  // forever while ord_0..ord_1 starve.
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const oldIso = new Date(now - day - 1000).toISOString();
  const mkDoc = (id) => ({
    id,
    data: () => ({ paymentStatus: 'AWAITING_PAYMENT', status: 'Pending', timestamp: oldIso }),
    ref: { id },
  });
  const allDocs = Array.from({ length: 4 }, (_, i) => mkDoc(`ord_${i}`));
  const state = new Map();
  const orderQ = {
    where: () => orderQ,
    limit: () => orderQ,
    orderBy: (field) => {
      if ((field?.fieldPath ?? field) === 'timestamp') {
        const err = new Error('The query requires an index.');
        err.code = 9;
        throw err;
      }
      orderQ._orderedBy = field;
      return orderQ;
    },
    startAfter: (cursor) => {
      orderQ._after = typeof cursor === 'string' ? cursor : cursor.id;
      return orderQ;
    },
    get: async () => {
      const after = orderQ._after;
      const docs = allDocs.filter((d) => !after || d.id > after).slice(0, 2);
      return { empty: docs.length === 0, docs };
    },
    _after: null,
    _orderedBy: null,
  };
  const db = {
    collection: (name) => {
      if (name === 'orders') return { where: () => orderQ };
      return {
        doc: () => ({
          get: async () => ({ exists: state.has('cursor'), data: () => state.get('cursor') }),
          set: async (data) => state.set('cursor', data),
          delete: async () => state.delete('cursor'),
        }),
      };
    },
    runTransaction: async (fn) => fn({
      get: async (ref) => ({ exists: true, data: () => allDocs.find((d) => d.id === ref.id).data() }),
      update: () => {},
    }),
  };
  orderQ._after = null;
  const run1 = await sweepStaleUnpaidOrders(db, { nowMs: now, batchLimit: 2, maxPages: 1, concurrency: 1 });
  assert.equal(run1.expired, 2);
  assert.equal(state.get('cursor')?.lastDocId, 'ord_1', 'cap stop persists the cursor');
  // Run 2 resumes after ord_1, scans the partial tail (2 docs = full page,
  // then the loop's next page is empty): either way the cursor must NOT
  // survive — the segment is exhausted and the next run wraps.
  orderQ._orderedBy = null;
  const run2 = await sweepStaleUnpaidOrders(db, { nowMs: now, batchLimit: 2, maxPages: 5, concurrency: 1 });
  assert.equal(run2.expired, 2);
  assert.equal(state.has('cursor'), false, 'exhausted segment clears the cursor (wrap next run)');
  // Run 3 wraps to the first document.
  orderQ._after = null;
  const run3 = await sweepStaleUnpaidOrders(db, { nowMs: now, batchLimit: 2, maxPages: 1, concurrency: 1 });
  assert.equal(run3.expired, 2);
  assert.equal(state.get('cursor')?.lastDocId, 'ord_1', 'wrapped run re-persists from the top');
});
