const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getOrderStatus,
  generateStatusToken,
  verifyStatusToken,
  serializeOrderStatus,
  probeRateKey,
  probeRateKeyFor,
  orderStatusRateKey,
  STATUS_PROBE_RATE_MAX,
} = require('../lib/orders/order_status');
const { buildKdsMirrorWrite } = require('../lib/orders/kds');

test('generateStatusToken creates URL-safe high-entropy tokens verified in constant time', () => {
  const tokenA = generateStatusToken();
  const tokenB = generateStatusToken();
  assert.match(tokenA, /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(tokenA, tokenB);
  assert.equal(verifyStatusToken(tokenA, tokenA), true);
  assert.equal(verifyStatusToken(tokenA, tokenB), false);
  assert.equal(verifyStatusToken(tokenA, ''), false);
  assert.equal(verifyStatusToken(tokenA, 'short'), false);
  assert.equal(verifyStatusToken(undefined, tokenA), false);
  assert.equal(verifyStatusToken(tokenA, `${tokenA}x`), false);
});

test('serializeOrderStatus returns only non-PII status fields and normalizes unknown statuses', () => {
  const out = serializeOrderStatus({
    orderId: 'LU-261206-120000-ABC',
    status: 'Preparing',
    paymentStatus: 'NOT PAID',
    type: 'Delivery',
    customerName: 'Juan Dela Cruz',
    customerPhone: '09171234567',
    customerAddress: '123 Secret St',
    lat: 9.02,
    lng: 125.51,
    statusToken: 'secret-token-should-not-leak-123456',
    timestamp: { toMillis: () => 1_700_000_000_000 },
    statusUpdatedAt: { toMillis: () => 1_700_000_060_000 },
  });

  assert.deepEqual(out, {
    orderId: 'LU-261206-120000-ABC',
    status: 'Preparing',
    paymentStatus: 'NOT PAID',
    type: 'Delivery',
    updatedAtMs: 1_700_000_060_000,
  });
  assert.equal('customerName' in out, false);
  assert.equal('customerPhone' in out, false);
  assert.equal('customerAddress' in out, false);
  assert.equal('statusToken' in out, false);

  const fallback = serializeOrderStatus({ status: 'BogusStatus', timestamp: 1234 });
  assert.equal(fallback.status, 'Pending');
  assert.equal(fallback.updatedAtMs, 1234);
});

test('serializeOrderStatus parses ISO-string paidAt (PayMongo settlement shape)', () => {
  const paidAt = new Date('2026-12-06T12:05:00.000Z');
  const out = serializeOrderStatus({
    status: 'Pending',
    paymentStatus: 'PAID',
    timestamp: { toMillis: () => 1_700_000_000_000 },
    paidAt: paidAt.toISOString(),
  });
  assert.equal(out.updatedAtMs, paidAt.getTime());

  const invalid = serializeOrderStatus({ status: 'Pending', paidAt: 'not-a-date', timestamp: 1234 });
  assert.equal(invalid.updatedAtMs, 1234, 'unparseable strings fall back to other timestamps');
});

test('pre-auth probe limiter keys into its own bucket above the success limit (A6)', () => {
  // The probe bucket is charged before any order read, so a forged flood
  // returns resource-exhausted without a Firestore read; its ceiling stays
  // well above legitimate receipt polling (every 15s) and above the 240/min
  // success limit so valid polls never share the probe budget.
  assert.equal(probeRateKey('203.0.113.7'), 'order_status_probe:203.0.113.7');
  assert.equal(probeRateKey(''), 'order_status_probe:unknown');
  assert.ok(STATUS_PROBE_RATE_MAX >= 600, 'probe ceiling bounds forged reads without throttling polls');
  // P3-4: no-IP probes key on docId, not the shared 'unknown' bucket, so one
  // misconfigured no-IP source cannot 429 legitimate polls shop-wide.
  assert.equal(probeRateKeyFor('docA'), 'order_status_probe:doc:docA');
  assert.notEqual(probeRateKeyFor('docA'), probeRateKeyFor('docB'));
});

test('post-token limiter is keyed per order, not per IP (shared-NAT receipt polling)', () => {
  // One carrier-NAT/school IP behind 60+ shoppers must not exhaust the
  // 240/min bucket for everyone: valid polls charge against their own order.
  const a = orderStatusRateKey('docA');
  const b = orderStatusRateKey('docB');
  assert.notStrictEqual(a, b);
  assert.match(a, /^order_status:doc:/);
  assert.ok(!a.includes('delete-me'), 'docId is used verbatim');
});

test('getOrderStatus charges the probe limiter only on the token-invalid path (F5)', async () => {
  // Counting fake limiter: keys are recorded in call order. A valid poll
  // must charge exactly one (per-order doc) slot; an invalid poll exactly
  // one (per-IP probe) slot; a missing order likewise. Pre-fix, valid
  // polls paid both (two writes per 15s poll per tab).
  const firestoreMod = require('firebase-admin/firestore');
  const securityMod = require('../lib/util/security');
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  const origGetFirestore = firestoreMod.getFirestore;
  const token = generateStatusToken();
  const orders = new Map([
    ['docA', { orderId: 'LU-1', status: 'Pending', paymentStatus: 'NOT PAID', type: 'Pickup', statusToken: token, timestamp: { toMillis: () => 1_700_000_000_000 } }],
  ]);
  const fakeDb = {
    collection() {
      return {
        doc(id) {
          return {
            async get() {
              const data = orders.get(id);
              return { exists: data !== undefined, data: () => data };
            },
          };
        },
      };
    },
  };
  const charges = [];
  securityMod.enforceFixedWindowRateLimit = async (key) => { charges.push(key); };
  firestoreMod.getFirestore = () => fakeDb;
  const req = (ip) => ({ data: { docId: 'docA', statusToken: token }, rawRequest: { headers: { 'x-forwarded-for': ip } } });
  try {
    const ok = await getOrderStatus.run(req('203.0.113.1'));
    assert.equal(ok.success, true);
    assert.deepEqual(charges, [orderStatusRateKey('docA')], 'a valid poll charges only the per-order limiter');

    charges.length = 0;
    await assert.rejects(
      () => getOrderStatus.run({ data: { docId: 'docA', statusToken: generateStatusToken() }, rawRequest: { headers: { 'x-forwarded-for': '203.0.113.2' } } }),
      (err) => err && err.code === 'not-found',
    );
    assert.deepEqual(charges, [probeRateKey('203.0.113.2')], 'an invalid token charges only the per-IP probe limiter');

    charges.length = 0;
    await assert.rejects(
      () => getOrderStatus.run({ data: { docId: 'missing', statusToken: token }, rawRequest: { headers: { 'x-forwarded-for': '203.0.113.3' } } }),
      (err) => err && err.code === 'not-found',
    );
    assert.deepEqual(charges, [probeRateKey('203.0.113.3')], 'a missing order charges only the probe limiter');

    // P3-4: with no derivable client IP the probe bucket keys on docId
    // instead of one shared 'unknown' bucket — a forged flood from a no-IP
    // source can no longer exhaust a shop-wide bucket and 429 everyone.
    charges.length = 0;
    await assert.rejects(
      () => getOrderStatus.run({ data: { docId: 'docA', statusToken: generateStatusToken() }, rawRequest: { headers: {} } }),
      (err) => err && err.code === 'not-found',
    );
    assert.deepEqual(charges, [probeRateKeyFor('docA')], 'a no-IP invalid poll charges the per-doc probe bucket, not the shared unknown bucket');
  } finally {
    securityMod.enforceFixedWindowRateLimit = origLimiter;
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('buildKdsMirrorWrite never copies statusToken into the staff kds_orders mirror', () => {
  const mirror = buildKdsMirrorWrite('doc123', {
    orderId: 'LU-261206-120000-ABC',
    statusToken: 'secret-token-should-not-mirror-123',
    status: 'Pending',
    type: 'Pickup',
    paymentMethod: 'Cash',
    paymentStatus: 'NOT PAID',
    customerName: 'Ana',
    items: [{ name: 'Burger Patty', variant: '', price: 55, quantity: 1 }],
    totalAmount: 55,
    timestamp: { toMillis: () => 1_700_000_000_000 },
  }, 1_700_000_000_000);
  assert.equal('statusToken' in mirror, false);
});
