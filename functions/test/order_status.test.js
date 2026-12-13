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
  probeMemCharge,
  probeMemScopedKey,
  PROBE_MEM_SCOPED_MAX,
  resetProbeMemCounts,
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

test('getOrderStatus charges the probe limiter only on the token-invalid path (F5, zero-write valid poll — audit M3, review D2)', async () => {
  // Counting fake limiters: keys are recorded in call order. A valid poll
  // must touch NO limiter at all (zero writes, zero reads — review D2
  // removed the dead read-only check against the never-charged bucket);
  // an invalid poll exactly one (per-IP probe) WRITE slot; a missing
  // order likewise. Pre-F5, valid polls paid both limiters; pre-M3 they
  // paid one write per 15s poll per tab.
  const firestoreMod = require('firebase-admin/firestore');
  const securityMod = require('../lib/util/security');
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  const origCheck = securityMod.checkFixedWindowRateLimit;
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
  const checks = [];
  securityMod.enforceFixedWindowRateLimit = async (key) => { charges.push(key); };
  // Tripwire: the read-only helper must never be called on the poll path
  // (review D2 — against a never-charged bucket it can only be dead code).
  securityMod.checkFixedWindowRateLimit = async (key) => { checks.push(key); throw new Error(`unexpected read-only limiter call: ${key}`); };
  firestoreMod.getFirestore = () => fakeDb;
  const req = (ip) => ({ data: { docId: 'docA', statusToken: token }, rawRequest: { headers: { 'x-forwarded-for': ip } } });
  try {
    const ok = await getOrderStatus.run(req('203.0.113.1'));
    assert.equal(ok.success, true);
    assert.deepEqual(charges, [], 'a valid poll charges no write slot (audit M3)');
    assert.deepEqual(checks, [], 'a valid poll makes no read-only limiter call either (review D2: dead guard removed)');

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
    assert.deepEqual(checks, [], 'no poll path calls the read-only limiter (review D2)');
  } finally {
    securityMod.enforceFixedWindowRateLimit = origLimiter;
    securityMod.checkFixedWindowRateLimit = origCheck;
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('probeMemCharge sheds a forged flood before any Firestore read (audit F2)', () => {
  // The pre-read in-memory gate: charges are free (no Firestore), the
  // 513th charge in a window trips, a different key is unaffected, and
  // the window resets after its TTL. Without this gate every forged
  // probe paid a full order read + a rate_limits write.
  resetProbeMemCounts();
  const now = 1_700_000_000_000;
  for (let i = 0; i < 512; i++) {
    assert.equal(probeMemCharge('order_status_probe:198.51.100.9', now), false, `charge ${i + 1} must pass`);
  }
  assert.equal(probeMemCharge('order_status_probe:198.51.100.9', now), true, 'the 513th charge in-window must trip');
  assert.equal(probeMemCharge('order_status_probe:198.51.100.10', now), false, 'a different source keeps its own bucket');
  assert.equal(probeMemCharge('order_status_probe:198.51.100.9', now + 60_001), false, 'the window resets after its TTL');
  resetProbeMemCounts();
});

test('IP+docId scoped probe bucket mirrors the Firestore probe ceiling (audit B-2)', () => {
  // One ORDER polled from one NAT: 512 polls in a minute (128+ receipt tabs)
  // must not trip the scoped bucket, while a forged flood against that one
  // order is still shed pre-read past the 2400 ceiling the Firestore probe
  // limiter already enforces. The broad per-IP bucket keeps its 512 cap.
  assert.equal(PROBE_MEM_SCOPED_MAX, STATUS_PROBE_RATE_MAX, 'scoped ceiling mirrors the Firestore probe limiter');
  const scoped = probeMemScopedKey('198.51.100.9', 'docA');
  assert.equal(scoped, 'order_status_probe:198.51.100.9:doc:docA');
  assert.notEqual(probeMemScopedKey('198.51.100.9', 'docA'), probeMemScopedKey('198.51.100.9', 'docB'), 'different orders keep different scoped buckets');
  assert.notEqual(probeMemScopedKey('198.51.100.9', 'docA'), probeMemScopedKey('198.51.100.10', 'docA'), 'different NATs keep different scoped buckets');
  resetProbeMemCounts();
  const now = 1_700_000_100_000;
  for (let i = 0; i < 512; i++) {
    assert.equal(probeMemCharge(scoped, now, PROBE_MEM_SCOPED_MAX), false, `scoped charge ${i + 1} must pass`);
  }
  assert.equal(probeMemCharge(scoped, now, PROBE_MEM_SCOPED_MAX), false, 'the 513th scoped charge passes: 512 was the broad per-IP cap, not the scoped ceiling');
  // Default (broad) ceiling still trips at 513 on the same key shape.
  resetProbeMemCounts();
  for (let i = 0; i < 512; i++) probeMemCharge('order_status_probe:198.51.100.9', now);
  assert.equal(probeMemCharge('order_status_probe:198.51.100.9', now), true, 'the broad per-IP bucket still trips at charge 513');
  resetProbeMemCounts();
});

test('checkFixedWindowRateLimit throws resource-exhausted only when the live bucket is saturated (retained utility, audit M3/D2)', async () => {
  // The helper is unused today (review D2 removed its only caller — a
  // check against a bucket nothing charges). It stays as a tested utility
  // for a future charge-elsewhere/check-here limiter. Direct exercise
  // against a fake rate_limits store: missing doc / stale window /
  // under-limit pass with
  // zero writes; a saturated live window throws without charging.
  const firestoreMod = require('firebase-admin/firestore');
  const { checkFixedWindowRateLimit, enforceFixedWindowRateLimit } = require('../lib/util/security');
  const origGetFirestore = firestoreMod.getFirestore;
  const store = new Map();
  const writes = [];
  const fakeDb = {
    collection(name) {
      assert.equal(name, 'rate_limits');
      return {
        doc(id) {
          return {
            async get() {
              const d = store.get(id);
              return { exists: d !== undefined, data: () => d };
            },
            // Only the write-charging limiter writes; record any write the
            // read-only check attempts (there must be none).
            set(data) { writes.push({ id, data }); store.set(id, data); },
            delete() { store.delete(id); },
          };
        },
      };
    },
    runTransaction: async () => { throw new Error('read-only check must not transact'); },
  };
  firestoreMod.getFirestore = () => fakeDb;
  try {
    // No bucket yet: passes, writes nothing.
    await checkFixedWindowRateLimit('probe:203.0.113.9', 5, 60_000);
    assert.equal(writes.length, 0);
    // Seed saturated / stale / under-limit buckets. The limiter hashes its
    // bucket key into a doc id (private hashToken in util/security.ts:
    // sha256 hex sliced to 32 chars), so the seeds must live under the
    // hashed ids the real function computes.
    const crypto = require('node:crypto');
    const hashToken = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
    const now = Date.now();
    store.set(hashToken('seeded'), { count: 5, windowStart: now });
    await assert.rejects(
      () => checkFixedWindowRateLimit('seeded', 5, 60_000),
      (err) => err && err.code === 'resource-exhausted',
    );
    assert.equal(writes.length, 0, 'the read-only check never writes');
    // A stale (rolled-over) window passes even at the cap.
    store.set(hashToken('stale'), { count: 99, windowStart: now - 120_000 });
    await checkFixedWindowRateLimit('stale', 5, 60_000);
    // Under-limit live window passes.
    store.set(hashToken('under'), { count: 4, windowStart: now });
    await checkFixedWindowRateLimit('under', 5, 60_000);
    assert.equal(typeof enforceFixedWindowRateLimit, 'function');
  } finally {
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
