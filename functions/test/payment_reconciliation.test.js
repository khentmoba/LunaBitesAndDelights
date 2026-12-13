const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const {
  resolveOrderDocId,
  verifyPaymongoSignature,
  verifyPaymongoSignatureDetailed,
  extractPaymongoWebhookEvent,
} = require('../lib/payments/webhook');
const {
  hasPaidPayment,
  hasPaidPaymentForAmount,
  paidPaymentAmountCentavos,
  hasFailedPayment,
  firstPaymentId,
  fetchCheckoutSessionDetailed,
  markOrderPaidOnce,
  markOrderPaymentFailed,
  recordPaymentException,
  resolveException,
} = require('../lib/payments/paymongo');
const { formatPaymentConfirmedMessage } = require('../lib/orders/notification_format');
const { settleVerifiedPaidSession } = require('../lib/payments/settlement');
const { hasMatchingCheckoutSession, verifyCheckoutPayment } = require('../lib/payments/verify_payment');
const { requireOrderAccess } = require('../lib/payments/verify_payment');
const { isLiveCheckoutSession, shouldMarkPaymentFailed } = require('../lib/payments/paymongo');
const {
  getPaymentExceptions,
  resolvePaymentException,
  normalizePaymentExceptionDoc,
  paymentExceptionListQuery,
  countOpenPaymentExceptions,
  backfillMissingOpenStatus,
  invalidateMissingStatusCount,
  PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT,
} = require('../lib/payments/payment_exceptions');
const { isOrderVisibleInKds, toIsoTimestamp, clampOrdersLimit, isAllowedStatusTransition } = require('../lib/orders/kds');
const { salesReportMessage } = require('../lib/reporting/aggregator');
const { kdsMirrorDoc, shouldNotifyKitchen } = require('../lib/orders/derived');
const {
  idempotentOrderDocId,
  orderPayloadFingerprint,
  legacyOrderPayloadFingerprint,
  matchesIdempotencyHash,
  orderIdentityFingerprint,
  orderCartFingerprint,
  matchesIdempotentOrder,
  buildPendingCorrectionWrite,
  fulfilmentChanged,
} = require('../lib/orders/place_order');
const { clientIpFromRequest } = require('../lib/util/security');
const { isCountableOrder } = require('../lib/util');
const { safeDateLabel } = require('../lib/reporting/daily_stats');
const { validateAndPriceItems } = require('../lib/payments/create_checkout');

// A paid session must land on the order document the kiosk wrote. PayMongo
// echoes our metadata back on the webhook, so the document id travels there
// while reference_number stays the human-facing order number.
test('prefers the order document id from metadata', () => {
  assert.strictEqual(
    resolveOrderDocId({
      reference_number: 'LU-260102-030405',
      metadata: { order_doc_id: 'aB3xY9zKq1LmN2pQr4St' },
    }),
    'aB3xY9zKq1LmN2pQr4St',
  );
});

test('order callables require a proof tied to the stored order', () => {
  const key = 'a'.repeat(32);
  const docId = idempotentOrderDocId(key);
  const statusToken = 'A'.repeat(32);
  const orderData = { orderId: 'LU-260101-000000-ABC', statusToken };
  // The printed display number alone is not proof (P2-3): it rides on
  // receipts/KDS/Telegram and is far less secret than the doc id. The
  // 192-bit status token minted at placement (or the idempotency-key proof
  // only the placing client holds) is.
  assert.throws(
    () => requireOrderAccess(undefined, false, docId, orderData, { orderId: orderData.orderId }),
    /Order reference mismatch/,
  );
  assert.doesNotThrow(() => requireOrderAccess(undefined, false, docId, orderData, { statusToken }));
  assert.doesNotThrow(() => requireOrderAccess(undefined, false, docId, orderData, { idempotencyKey: key }));
  // Legacy orders without a stored statusToken: the display-number proof is
  // the only one they can present, so it still admits (pre-backfill window).
  assert.doesNotThrow(() => requireOrderAccess(undefined, false, docId, { orderId: orderData.orderId }, { orderId: orderData.orderId }));
  assert.doesNotThrow(() => requireOrderAccess('staff', true, 'other-doc', orderData, {}));
  assert.doesNotThrow(() => requireOrderAccess('admin', true, 'other-doc', orderData, {}));
  assert.throws(
    () => requireOrderAccess('staff', false, 'other-doc', orderData, {}),
    /Order reference mismatch/,
  );
  assert.throws(
    () => requireOrderAccess(undefined, false, docId, orderData, {}),
    /Order reference mismatch/,
  );
  assert.throws(
    () => requireOrderAccess(undefined, false, docId, orderData, { statusToken: 'b'.repeat(32) }),
    /Order reference mismatch/,
  );
  assert.throws(
    () => requireOrderAccess(undefined, false, docId, orderData, { orderId: 'LU-FORGED', idempotencyKey: 'b'.repeat(32) }),
    /Order reference mismatch/,
  );
});

test('verifyCheckoutPayment PAID short-circuit still requires order proof (audit L1)', async () => {
  // Pre-fix, anyone holding the doc id learned PAID status with no proof at
  // all. The GCash page always sends orderId + statusToken on every verify
  // poll, so gating the short-circuit on requireOrderAccess leaves paid
  // customers unaffected while denying bare doc-id holders.
  const firestoreMod = require('firebase-admin/firestore');
  const securityMod = require('../lib/util/security');
  const origGetFirestore = firestoreMod.getFirestore;
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  const origCheck = securityMod.checkFixedWindowRateLimit;
  securityMod.enforceFixedWindowRateLimit = async () => undefined;
  securityMod.checkFixedWindowRateLimit = async () => undefined;
  const statusToken = 'A'.repeat(32);
  const orderData = {
    orderId: 'LU-260101-000000-ABC',
    paymentStatus: 'PAID',
    statusToken,
    totalAmount: 100,
  };
  const fakeDb = {
    collection() {
      return {
        doc() {
          return {
            async get() { return { exists: true, data: () => orderData }; },
          };
        },
      };
    },
  };
  firestoreMod.getFirestore = () => fakeDb;
  const req = (data) => ({
    data,
    auth: undefined,
    rawRequest: { headers: { 'x-forwarded-for': '203.0.113.7' } },
  });
  try {
    // Valid proof: short-circuit returns PAID (session never re-checked).
    const ok = await verifyCheckoutPayment.run(req({
      orderDocId: 'ordpaid1',
      checkoutSessionId: 'cs_live_1',
      orderId: 'LU-260101-000000-ABC',
      statusToken,
    }));
    assert.deepEqual(ok, { paid: true, paymentStatus: 'PAID' });
    // Display number alone (no token) on a token-bearing paid order: denied.
    await assert.rejects(
      () => verifyCheckoutPayment.run(req({
        orderDocId: 'ordpaid1',
        checkoutSessionId: 'cs_live_1',
        orderId: 'LU-260101-000000-ABC',
      })),
      (err) => err && err.code === 'permission-denied',
      'PAID + display-number-only must not disclose PAID status',
    );
    // No proof at all (bare doc-id holder): denied.
    await assert.rejects(
      () => verifyCheckoutPayment.run(req({
        orderDocId: 'ordpaid1',
        checkoutSessionId: 'cs_live_1',
      })),
      (err) => err && err.code === 'permission-denied',
      'PAID + no proof must not disclose PAID status',
    );
    // Wrong token: denied.
    await assert.rejects(
      () => verifyCheckoutPayment.run(req({
        orderDocId: 'ordpaid1',
        checkoutSessionId: 'cs_live_1',
        statusToken: 'b'.repeat(32),
      })),
      (err) => err && err.code === 'permission-denied',
      'PAID + wrong token must be denied',
    );
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
    securityMod.enforceFixedWindowRateLimit = origLimiter;
    securityMod.checkFixedWindowRateLimit = origCheck;
  }
});

test('falls back to reference_number for sessions created before this change', () => {
  assert.strictEqual(
    resolveOrderDocId({ reference_number: 'LU-48213' }),
    'LU-48213',
  );
});

test('ignores metadata that is not a plain document id', () => {
  assert.strictEqual(
    resolveOrderDocId({
      reference_number: 'LU-48213',
      metadata: { order_doc_id: 'orders/../../admin' },
    }),
    'LU-48213',
  );
});

test('returns null when the payload has no usable id', () => {
  assert.strictEqual(resolveOrderDocId({}), null);
  assert.strictEqual(resolveOrderDocId(null), null);
  assert.strictEqual(resolveOrderDocId({ reference_number: 42 }), null);
  assert.strictEqual(
    resolveOrderDocId({ metadata: { order_doc_id: 'has spaces' } }),
    null,
  );
});

test('verifyPaymongoSignature validates HMAC-SHA256 and timestamp replay window when secret is set', () => {
  const secret = 'whsec_test_123';
  const rawBody = JSON.stringify({ data: { id: 'cs_1' } });
  const t = '1700000000';
  const nowSec = 1700000050;
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  assert.strictEqual(verifyPaymongoSignature(`t=${t},te=${sig}`, rawBody, secret, nowSec), true);
  assert.strictEqual(verifyPaymongoSignature(`t=${t},li=${'0'.repeat(64)},te=${sig}`, rawBody, secret, nowSec), true, 'matches valid te when both li and te are present');
  assert.strictEqual(verifyPaymongoSignature(`t=${t},te=${sig}`, rawBody, secret, 1700000400), false, 'stale timestamp rejected');
  assert.strictEqual(verifyPaymongoSignature(`t=${t},te=${sig}`, rawBody, secret, 1699999600), false, 'future timestamp rejected');
  assert.strictEqual(verifyPaymongoSignature(`t=${t},te=${'0'.repeat(64)}`, rawBody, secret, nowSec), false);
  assert.strictEqual(verifyPaymongoSignature(`t=${t},te=${'z'.repeat(64)}`, rawBody, secret, nowSec), false);
  assert.strictEqual(verifyPaymongoSignature(`t=${t},te=short`, rawBody, secret, nowSec), false);
  assert.strictEqual(verifyPaymongoSignature(undefined, rawBody, secret, nowSec), false);
});

test('verifyPaymongoSignatureDetailed distinguishes stale-authentic from invalid (F7)', () => {
  const secret = 'whsec_test_123';
  const rawBody = JSON.stringify({ data: { id: 'cs_1' } });
  const t = '1700000000';
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  // Fresh + valid HMAC.
  assert.strictEqual(verifyPaymongoSignatureDetailed(`t=${t},te=${sig}`, rawBody, secret, 1700000050), 'valid');
  // Valid HMAC but outside the freshness window (past and future): authentic
  // delivery that must be rejected yet recorded for reconciliation.
  assert.strictEqual(verifyPaymongoSignatureDetailed(`t=${t},te=${sig}`, rawBody, secret, 1700000400), 'stale-timestamp');
  assert.strictEqual(verifyPaymongoSignatureDetailed(`t=${t},te=${sig}`, rawBody, secret, 1699999600), 'stale-timestamp');
  // Wrong HMAC, missing secret, and malformed headers stay 'invalid'.
  assert.strictEqual(verifyPaymongoSignatureDetailed(`t=${t},te=${'0'.repeat(64)}`, rawBody, secret, 1700000050), 'invalid');
  assert.strictEqual(verifyPaymongoSignatureDetailed(`t=${t},te=${sig}`, rawBody, undefined, 1700000050), 'invalid');
  assert.strictEqual(verifyPaymongoSignatureDetailed(undefined, rawBody, secret, 1700000050), 'invalid');
  assert.strictEqual(verifyPaymongoSignatureDetailed('not-a-valid-header', rawBody, secret, 1700000050), 'invalid');
  // The boolean wrapper only accepts 'valid'.
  assert.strictEqual(verifyPaymongoSignature(`t=${t},te=${sig}`, rawBody, secret, 1700000400), false);
});

test('getPaymentExceptions is staff-only and lists OPEN newest-first with bounds', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  const mkException = (id, patch = {}) => ({
    id,
    data: () => ({
      sessionId: `cs_${id}`,
      paymentId: `pay_${id}`,
      orderDocId: `ord_${id}`,
      referenceNumber: `LU-${id}`,
      paidCentavos: 6000,
      expectedCentavos: 6000,
      reason: 'amount_mismatch',
      source: 'webhook',
      status: 'OPEN',
      lastSeenAt: '2026-12-03T05:00:00.000Z',
      ...patch,
    }),
  });
  const allDocs = [
    mkException('old-open', { lastSeenAt: '2026-12-01T05:00:00.000Z' }),
    mkException('new-open', { lastSeenAt: '2026-12-03T05:00:00.000Z' }),
    mkException('resolved1', { status: 'RESOLVED', lastSeenAt: '2026-12-02T05:00:00.000Z' }),
  ];
  const statusOf = (doc) => {
    const s = doc.data().status;
    return typeof s === 'string' && s.length > 0 ? s : 'OPEN';
  };
  const byNewest = (docs) => [...docs].sort((a, b) => (a.data().lastSeenAt < b.data().lastSeenAt ? 1 : -1));
  const col = {
    where(field, op, value) {
      assert.strictEqual(field, 'status');
      return {
        orderBy() {
          return {
            limit(n) {
              return { async get() { return { docs: byNewest(allDocs.filter((d) => statusOf(d) === value)).slice(0, n) }; } };
            },
          };
        },
      };
    },
    orderBy() {
      return { limit(n) { return { async get() { return { docs: byNewest(allDocs).slice(0, n) }; } }; } };
    },
  };
  firestoreMod.getFirestore = () => ({ collection: () => col });
  const asStaff = (data) => ({ auth: { uid: 'staff_anna', token: { role: 'staff' } }, data });
  try {
    await assert.rejects(
      getPaymentExceptions.run({ data: {} }),
      (err) => err.code === 'unauthenticated',
    );
    await assert.rejects(
      getPaymentExceptions.run({ auth: { uid: 'cust_1', token: { role: 'customer' } }, data: {} }),
      (err) => err.code === 'permission-denied',
    );

    const openRes = await getPaymentExceptions.run(asStaff({}));
    assert.strictEqual(openRes.success, true);
    assert.deepStrictEqual(openRes.exceptions.map((e) => e.id), ['new-open', 'old-open']);
    assert.strictEqual(openRes.exceptions[0].sessionId, 'cs_new-open');
    assert.strictEqual(openRes.exceptions[0].paidCentavos, 6000);

    const resolvedRes = await getPaymentExceptions.run(asStaff({ status: 'RESOLVED' }));
    assert.deepStrictEqual(resolvedRes.exceptions.map((e) => e.id), ['resolved1']);

    const allRes = await getPaymentExceptions.run(asStaff({ status: 'ALL', limit: 10 }));
    assert.deepStrictEqual(allRes.exceptions.map((e) => e.id), ['new-open', 'resolved1', 'old-open']);

    const clamped = await getPaymentExceptions.run(asStaff({ status: 'ALL', limit: 9999 }));
    assert.strictEqual(clamped.exceptions.length, 3);
    assert.ok(PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT >= 3);

    const bogus = await getPaymentExceptions.run(asStaff({ status: 'GARBAGE' }));
    assert.deepStrictEqual(bogus.exceptions.map((e) => e.id), ['new-open', 'old-open'], 'unknown status falls back to OPEN');
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('getPaymentExceptions reports hasMore only when a probe doc exists beyond the page (audit P3)', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  const mk = (id, day) => ({
    id,
    data: () => ({
      sessionId: `cs_${id}`, paymentId: `pay_${id}`, orderDocId: `ord_${id}`,
      referenceNumber: `LU-${id}`, paidCentavos: 6000, expectedCentavos: 6000,
      reason: 'amount_mismatch', source: 'webhook', status: 'OPEN',
      lastSeenAt: `2026-12-${String(day).padStart(2, '0')}T05:00:00.000Z`,
    }),
  });
  // Exactly at the cap: 100 OPEN, nothing older. hasMore must be false.
  const exactDocs = Array.from({ length: PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT }, (_, i) => mk(`e${i}`, 28 - (i % 28)));
  // One past the cap: 101 OPEN.
  const overDocs = [...exactDocs, mk('one-more', 1)];
  const makeCol = (allDocs) => ({
    where() {
      return {
        orderBy() {
          return {
            limit(n) {
              return {
                async get() {
                  const sorted = [...allDocs].sort((a, b) => (a.data().lastSeenAt < b.data().lastSeenAt ? 1 : -1));
                  return { docs: sorted.slice(0, n) };
                },
              };
            },
          };
        },
      };
    },
    orderBy() {
      return { limit: (n) => ({ async get() { return { docs: allDocs.slice(0, n) }; } }) };
    },
  });
  const asStaff = (data) => ({ auth: { uid: 'staff_anna', token: { role: 'staff' } }, data });
  try {
    firestoreMod.getFirestore = () => ({ collection: () => makeCol(exactDocs) });
    const exact = await getPaymentExceptions.run(asStaff({ status: 'OPEN' }));
    assert.strictEqual(exact.exceptions.length, PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT);
    assert.strictEqual(exact.hasMore, false, 'exactly 100 with nothing older is not truncated');

    firestoreMod.getFirestore = () => ({ collection: () => makeCol(overDocs) });
    const over = await getPaymentExceptions.run(asStaff({ status: 'OPEN' }));
    assert.strictEqual(over.exceptions.length, PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT);
    assert.strictEqual(over.hasMore, true, 'a 101st doc means older exceptions exist');

    firestoreMod.getFirestore = () => ({ collection: () => makeCol(exactDocs.slice(0, 3)) });
    const small = await getPaymentExceptions.run(asStaff({ status: 'OPEN', limit: 10 }));
    assert.strictEqual(small.hasMore, false);
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('backfillMissingOpenStatus stamps only missing-status rows and is idempotent (audit P3)', async () => {
  // Round 2 (D6): stamping is a per-doc CAS transaction — re-read, write
  // only if the status is still missing — so a RESOLVE landing between the
  // scan read and the stamp is never overwritten back to OPEN.
  const store = new Map([
    ['a', { status: 'OPEN' }],
    ['b', {}],
    ['c', { status: 'RESOLVED' }],
    ['d', { status: '' }],
  ]);
  const snapOf = (id) => ({ exists: store.has(id), data: () => ({ ...store.get(id) }) });
  const docs = [...store.keys()].map((id) => ({ id, ref: { id }, data: () => ({ ...store.get(id) }) }));
  const db = {
    collection() {
      return {
        orderBy() {
          const query = {
            limit: (n) => ({ async get() { return { docs: docs.slice(0, n) }; } }),
            startAfter: () => ({ limit: () => ({ async get() { return { docs: [] }; } }) }),
          };
          return query;
        },
      };
    },
    async runTransaction(fn) {
      return fn({
        get: async (ref) => snapOf(ref.id),
        update(ref, patch) { store.set(ref.id, { ...store.get(ref.id), ...patch }); },
      });
    },
  };
  const dry = await backfillMissingOpenStatus(db, { log: () => {} });
  assert.deepStrictEqual(dry, { scanned: 4, missingStatusFound: 2, stamped: 0, capped: false });
  assert.strictEqual('status' in store.get('b'), false, 'dry run writes nothing');

  const applied = await backfillMissingOpenStatus(db, { apply: true, log: () => {} });
  assert.strictEqual(applied.stamped, 2);
  assert.strictEqual(store.get('b').status, 'OPEN');
  assert.strictEqual(store.get('d').status, 'OPEN');
  assert.strictEqual(store.get('c').status, 'RESOLVED', 'RESOLVED rows are never touched');

  const again = await backfillMissingOpenStatus(db, { apply: true, log: () => {} });
  assert.strictEqual(again.missingStatusFound, 0, 'second run finds nothing to stamp');
  assert.strictEqual(again.stamped, 0);

  // D6 race: doc 'e' reads as missing-status at scan time but is RESOLVED
  // by stamp time (staff resolved it in between). CAS must skip it.
  store.set('e', {});
  const raceDocs = [...docs, { id: 'e', ref: { id: 'e' }, data: () => ({}) }];
  const raceDb = {
    collection() {
      return {
        orderBy() {
          const query = {
            limit: (n) => ({ async get() { return { docs: raceDocs.slice(0, n) }; } }),
            startAfter: () => ({ limit: () => ({ async get() { return { docs: [] }; } }) }),
          };
          return query;
        },
      };
    },
    async runTransaction(fn) {
      return fn({
        get: async (ref) => {
          // Simulate the racing resolve landing between scan and stamp.
          if (ref.id === 'e') store.set('e', { status: 'RESOLVED' });
          return snapOf(ref.id);
        },
        update(ref, patch) { store.set(ref.id, { ...store.get(ref.id), ...patch }); },
      });
    },
  };
  for (const id of ['a', 'b', 'c', 'd']) store.delete(id);
  const raced = await backfillMissingOpenStatus(raceDb, { apply: true, log: () => {} });
  assert.strictEqual(store.get('e').status, 'RESOLVED', 'CAS re-read prevents resurrecting a concurrently-resolved doc');
  assert.strictEqual(raced.stamped, 0, 'the raced doc is not stamped');
});

// H2: without the composite index the fallback must page past a newest-first
// window full of RESOLVED rows instead of starving older OPEN exceptions.
test('getPaymentExceptions fallback pages past RESOLVED rows to find OPEN', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  const mk = (id, status, day) => ({
    id,
    data: () => ({
      sessionId: `cs_${id}`,
      paymentId: `pay_${id}`,
      orderDocId: `ord_${id}`,
      referenceNumber: `LU-${id}`,
      paidCentavos: 6000,
      expectedCentavos: 6000,
      reason: 'amount_mismatch',
      source: 'webhook',
      status,
      lastSeenAt: `2026-12-${String(day).padStart(2, '0')}T05:00:00.000Z`,
    }),
  });
  // 405 RESOLVED (days 1..28 reused with suffixes) newer than one old OPEN:
  // the old single-window fallback (newest 400) would never surface it.
  const resolved = [];
  for (let i = 0; i < 405; i++) resolved.push(mk(`r${i}`, 'RESOLVED', 10 + (i % 18)));
  const oldOpen = mk('ancient-open', 'OPEN', 1);
  const all = [...resolved, oldOpen].sort((a, b) => (a.data().lastSeenAt < b.data().lastSeenAt ? 1 : -1));
  const indexOf = (doc) => all.indexOf(doc);
  const col = {
    where() {
      return { orderBy() { return { limit() { return { async get() { const e = new Error('requires an index'); e.code = 9; throw e; } }; } }; } };
    },
    orderBy(field, dir) {
      assert.strictEqual(field, 'lastSeenAt');
      assert.strictEqual(dir, 'desc');
      let afterIdx = -1;
      const query = {
        startAfter(doc) { afterIdx = indexOf(doc); return query; },
        limit(n) {
          return {
            async get() {
              return { docs: all.slice(afterIdx + 1, afterIdx + 1 + n) };
            },
          };
        },
      };
      return query;
    },
  };
  firestoreMod.getFirestore = () => ({ collection: () => col });
  const asStaff = (data) => ({ auth: { uid: 'staff_anna', token: { role: 'staff' } }, data });
  try {
    const res = await getPaymentExceptions.run(asStaff({ status: 'OPEN', limit: 5 }));
    assert.strictEqual(res.success, true);
    assert.deepStrictEqual(res.exceptions.map((e) => e.id), ['ancient-open'], 'paged fallback must reach the old OPEN beyond the newest-400 window');
    assert.strictEqual(res.hasMore, false, 'a complete sub-cap scan proves nothing older exists');
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('getPaymentExceptions capped fallback scan reports hasMore true (unknown is not absent)', async () => {
  // Round 3 (D11): the newest 1,000 docs (the fallback scan cap) are
  // RESOLVED, one OPEN sits past the window. hasMore must be true because
  // the capped scan cannot prove nothing older exists — the staff banner
  // must show. Distinct descending timestamps put the OPEN strictly last.
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  const mk = (i) => ({
    id: `d${i}`,
    data: () => ({
      sessionId: `cs_d${i}`, paymentId: `pay_d${i}`, orderDocId: `ord_d${i}`,
      referenceNumber: `LU-d${i}`, paidCentavos: 6000, expectedCentavos: 6000,
      reason: 'amount_mismatch', source: 'webhook',
      status: i === 1000 ? 'OPEN' : 'RESOLVED',
      // Strictly decreasing instants ensure a total newest-first order.
      lastSeenAt: new Date(Date.UTC(2027, 0, 1, 0, 0, 0) - i * 1000).toISOString(),
    }),
  });
  const allDocs = Array.from({ length: 1001 }, (_, i) => mk(i));
  const indexOf = (doc) => allDocs.indexOf(doc);
  const col = {
    where() {
      return { orderBy() { return { limit() { return { async get() { const e = new Error('requires an index'); e.code = 9; throw e; } }; } }; } };
    },
    orderBy(field, dir) {
      assert.strictEqual(field, 'lastSeenAt');
      assert.strictEqual(dir, 'desc');
      let afterIdx = -1;
      const query = {
        startAfter(doc) { afterIdx = indexOf(doc); return query; },
        limit(n) {
          return {
            async get() {
              return { docs: allDocs.slice(afterIdx + 1, afterIdx + 1 + n) };
            },
          };
        },
      };
      return query;
    },
  };
  firestoreMod.getFirestore = () => ({ collection: () => col });
  const asStaff = (data) => ({ auth: { uid: 'staff_anna', token: { role: 'staff' } }, data });
  try {
    const res = await getPaymentExceptions.run(asStaff({ status: 'OPEN', limit: 5 }));
    assert.strictEqual(res.success, true);
    assert.deepStrictEqual(res.exceptions.map((e) => e.id), [], 'the only OPEN sits past the 1,000-doc scan window');
    assert.strictEqual(res.hasMore, true, 'a capped scan cannot prove nothing older exists');
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('resolvePaymentException is staff-only, marks OPEN resolved, and leaves resolved docs terminal', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  const store = new Map();
  store.set('cs_open1', { sessionId: 'cs_open1', status: 'OPEN', reason: 'amount_mismatch' });
  store.set('cs_done1', { sessionId: 'cs_done1', status: 'RESOLVED', resolvedBy: 'staff_1', resolvedAt: '2026-12-01T00:00:00.000Z' });
  const fakeDb = {
    collection(name) {
      assert.strictEqual(name, 'paymentExceptions');
      return {
        doc(id) {
          return { id };
        },
      };
    },
    async runTransaction(fn) {
      return fn({
        get: async (ref) => {
          const data = store.get(ref.id);
          return { exists: data !== undefined, data: () => data };
        },
        set: (ref, payload, opts) => {
          const prev = opts?.merge ? (store.get(ref.id) || {}) : {};
          store.set(ref.id, { ...prev, ...payload });
        },
      });
    },
  };
  firestoreMod.getFirestore = () => fakeDb;
  // Audit M1: resolvePaymentException fails closed on inconclusive
  // revocation checks, so the staff seam must carry a live bearer with
  // Auth mocked to resolve it — exactly like production callFn traffic.
  const authMod = require('firebase-admin/auth');
  const origGetAuth = authMod.getAuth;
  authMod.getAuth = () => ({ verifyIdToken: async () => ({ uid: 'staff_anna' }) });
  const asStaff = (data) => ({
    auth: { uid: 'staff_anna', token: { role: 'staff' } },
    data,
    rawRequest: { headers: { authorization: 'Bearer live-token' } },
  });
  try {
    await assert.rejects(
      resolvePaymentException.run({ data: { sessionId: 'cs_open1' } }),
      (err) => err.code === 'unauthenticated',
    );
    await assert.rejects(
      resolvePaymentException.run({ auth: { uid: 'cust_1', token: { role: 'customer' } }, data: { sessionId: 'cs_open1' } }),
      (err) => err.code === 'permission-denied',
    );
    await assert.rejects(
      resolvePaymentException.run(asStaff({})),
      (err) => err.code === 'invalid-argument',
    );

    const resolved = await resolvePaymentException.run(asStaff({ sessionId: 'cs_open1' }));
    assert.deepStrictEqual(resolved, { success: true, status: 'resolved', sessionId: 'cs_open1', count: 1 });
    const doc = store.get('cs_open1');
    assert.strictEqual(doc.status, 'RESOLVED');
    assert.strictEqual(doc.resolvedBy, 'staff_anna');
    assert.ok(doc.resolvedAt, 'resolvedAt is stamped');

    const again = await resolvePaymentException.run(asStaff({ sessionId: 'cs_open1' }));
    assert.deepStrictEqual(again, { success: true, status: 'already-resolved', sessionId: 'cs_open1', count: 1 });
    assert.strictEqual(store.get('cs_open1').resolvedBy, 'staff_anna', 'a second resolve keeps the first resolver');

    const already = await resolvePaymentException.run(asStaff({ sessionId: 'cs_done1' }));
    assert.deepStrictEqual(already, { success: true, status: 'already-resolved', sessionId: 'cs_done1', count: 1 });
    assert.strictEqual(store.get('cs_done1').resolvedBy, 'staff_1', 'pre-resolved doc is untouched');

    await assert.rejects(
      resolvePaymentException.run(asStaff({ sessionId: 'cs_missing' })),
      (err) => err.code === 'not-found',
    );
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
    authMod.getAuth = origGetAuth;
  }
});

test('getPaymentExceptions falls back to a bounded scan when the composite index is missing', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  const mkException = (id, patch = {}) => ({
    id,
    data: () => ({
      sessionId: `cs_${id}`,
      paymentId: `pay_${id}`,
      orderDocId: '',
      referenceNumber: '',
      paidCentavos: null,
      expectedCentavos: null,
      reason: 'order_not_found',
      source: 'webhook',
      status: 'OPEN',
      lastSeenAt: '2026-12-03T05:00:00.000Z',
      ...patch,
    }),
  });
  const allDocs = [
    mkException('a', { lastSeenAt: '2026-12-01T05:00:00.000Z' }),
    mkException('b', { status: 'RESOLVED', lastSeenAt: '2026-12-02T05:00:00.000Z' }),
    mkException('c', { lastSeenAt: '2026-12-03T05:00:00.000Z' }),
  ];
  const indexError = () => {
    const err = new Error('9 FAILED_PRECONDITION: The query requires an index.');
    err.code = 9;
    return err;
  };
  const col = {
    where() {
      return {
        orderBy() {
          return { limit() { return { async get() { throw indexError(); } }; } };
        },
      };
    },
    orderBy() {
      return {
        limit(n) {
          return {
            async get() {
              return { docs: [...allDocs].sort((x, y) => (x.data().lastSeenAt < y.data().lastSeenAt ? 1 : -1)).slice(0, n) };
            },
          };
        },
      };
    },
  };
  firestoreMod.getFirestore = () => ({ collection: () => col });
  try {
    const res = await getPaymentExceptions.run({ auth: { uid: 'staff_anna', token: { role: 'staff' } }, data: {} });
    assert.deepStrictEqual(res.exceptions.map((e) => e.id), ['c', 'a']);
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('getPaymentExceptions fallback pages past 400 newer RESOLVED docs to find an older OPEN one', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
  const mkDoc = (id, status, i) => ({
    id,
    data: () => ({
      sessionId: `cs_${id}`,
      paymentId: `pay_${id}`,
      orderDocId: '',
      referenceNumber: '',
      paidCentavos: null,
      expectedCentavos: null,
      reason: 'amount_mismatch',
      source: 'webhook',
      status,
      lastSeenAt: new Date(baseMs + i * 1000).toISOString(),
    }),
  });
  const oldOpen = mkDoc('old-open', 'OPEN', 0);
  const many = [];
  for (let i = 1; i <= 500; i++) many.push(mkDoc(`r${i}`, 'RESOLVED', i));
  const allDocs = [oldOpen, ...many];
  const sortedDesc = [...allDocs].sort((a, b) => (a.data().lastSeenAt < b.data().lastSeenAt ? 1 : -1));
  const indexError = () => {
    const err = new Error('9 FAILED_PRECONDITION: The query requires an index.');
    err.code = 9;
    return err;
  };
  const col = {
    where() {
      return {
        orderBy() {
          return { limit() { return { async get() { throw indexError(); } }; } };
        },
      };
    },
    orderBy() {
      const q = {
        _cursor: null,
        startAfter(doc) { q._cursor = doc; return q; },
        limit(n) {
          q._n = n;
          return {
            async get() {
              const start = q._cursor ? sortedDesc.indexOf(q._cursor) + 1 : 0;
              return { docs: sortedDesc.slice(start, start + n) };
            },
          };
        },
      };
      return q;
    },
  };
  firestoreMod.getFirestore = () => ({ collection: () => col });
  try {
    const res = await getPaymentExceptions.run({ auth: { uid: 'staff_anna', token: { role: 'staff' } }, data: { limit: 10 } });
    assert.deepStrictEqual(res.exceptions.map((e) => e.id), ['old-open'], 'paged fallback must reach the OPEN doc past newer RESOLVED ones');
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('normalizePaymentExceptionDoc caps fields and nulls non-numeric amounts', () => {
  const dto = normalizePaymentExceptionDoc('x1', {
    sessionId: 'cs_1',
    paidCentavos: '6000',
    expectedCentavos: 6000,
    reason: 'r'.repeat(500),
    status: '',
    lastSeenAt: '2026-12-03T05:00:00.000Z',
    expireAt: { toDate: () => new Date('2027-06-01T00:00:00.000Z') },
  });
  assert.strictEqual(dto.id, 'x1');
  assert.strictEqual(dto.paidCentavos, null);
  assert.strictEqual(dto.expectedCentavos, 6000);
  assert.strictEqual(dto.reason.length, 300);
  assert.strictEqual(dto.status, 'OPEN');
  assert.strictEqual(dto.expireAt, '2027-06-01T00:00:00.000Z');
  assert.strictEqual(normalizePaymentExceptionDoc('x2', undefined).status, 'OPEN');
});

test('paymentExceptionListQuery orders ALL without a status filter', () => {
  const calls = [];
  const col = {
    where(...args) { calls.push(['where', ...args]); return { orderBy: () => ({ limit: () => 'filtered' }) }; },
    orderBy(...args) { calls.push(['orderBy', ...args]); return { limit: () => 'all' }; },
  };
  assert.strictEqual(paymentExceptionListQuery(col, 'OPEN', 5), 'filtered');
  assert.strictEqual(paymentExceptionListQuery(col, 'ALL', 5), 'all');
  assert.deepStrictEqual(calls, [
    ['where', 'status', '==', 'OPEN'],
    ['orderBy', 'lastSeenAt', 'desc'],
  ]);
});

test('validateAndPriceItems enforces server prices and rejects tampered totals/variants', () => {
  const { validateAndPriceItems } = require('../lib/payments/create_checkout');
  const ok = validateAndPriceItems([
    { name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 2 },
    { name: 'Burger Patty', variant: '', price: 55, quantity: 1 },
  ]);
  assert.strictEqual(ok.total, 175);
  assert.strictEqual(ok.items[0].total, 120);
  assert.throws(() => validateAndPriceItems([{ name: 'Shawarma Wrap', variant: 'Buy 1 Take 1', price: 60, quantity: 1 }]), /Price mismatch/);
  assert.throws(() => validateAndPriceItems([{ name: 'Fake Item', variant: '', price: 1, quantity: 1 }]), /Unknown item/);
});

test('validateAndPriceItems enforces multi-select flavour count, labels, and price', () => {
  const { validateAndPriceItems } = require('../lib/payments/create_checkout');
  // Valid 3-flavour bundle at the bundle price.
  const ok = validateAndPriceItems([
    { name: '3 for ₱100 Coolers', variant: 'Purple Taro, Dark Chocolate, Choco Kisses', price: 100, quantity: 1 },
  ]);
  assert.strictEqual(ok.total, 100);
  // 8 flavours labelled on a 3-flavour bundle must be rejected even though
  // the price is a known subset sum.
  assert.throws(
    () => validateAndPriceItems([{ name: '3 for ₱100 Coolers', variant: 'Purple Taro, Cookies N Cream, Dark Chocolate, Black Forest, Leche Flan, Strawberry, Rocky Road, Choco Kisses', price: 100, quantity: 1 }]),
    /Invalid variant/,
  );
  // Unknown flavour, duplicate flavour, and empty variant are all rejected.
  assert.throws(
    () => validateAndPriceItems([{ name: '3 for ₱100 Coolers', variant: 'Purple Taro, Banana Split Surprise', price: 100, quantity: 1 }]),
    /Invalid variant/,
  );
  assert.throws(
    () => validateAndPriceItems([{ name: '3 for ₱100 Coolers', variant: 'Purple Taro, Purple Taro', price: 100, quantity: 1 }]),
    /Invalid variant/,
  );
  assert.throws(
    () => validateAndPriceItems([{ name: '3 for ₱100 Coolers', variant: '', price: 100, quantity: 1 }]),
    /Invalid variant/,
  );
  // Buy 1 Take 1 Fries allows exactly 2 flavours; Large Fries allows 1.
  assert.strictEqual(
    validateAndPriceItems([{ name: 'Buy 1 Take 1 French Fries', variant: 'Cheese, BBQ', price: 50, quantity: 1 }]).total,
    50,
  );
  assert.throws(
    () => validateAndPriceItems([{ name: 'Buy 1 Take 1 French Fries', variant: 'Cheese, BBQ, Sour Cream', price: 50, quantity: 1 }]),
    /Invalid variant/,
  );
  assert.throws(
    () => validateAndPriceItems([{ name: 'Large Fries', variant: 'Cheese, BBQ', price: 75, quantity: 1 }]),
    /Invalid variant/,
  );
  // A staff base-price override reprices the bundle; the old base price is
  // only accepted with the explicit base-price fallback (checkout retry).
  const withOverride = { overridesByName: { '3 for ₱100 Coolers': { price: 90 } } };
  assert.strictEqual(
    validateAndPriceItems([{ name: '3 for ₱100 Coolers', variant: 'Purple Taro', price: 90, quantity: 1 }], withOverride).total,
    90,
  );
  assert.throws(
    () => validateAndPriceItems([{ name: '3 for ₱100 Coolers', variant: 'Purple Taro', price: 100, quantity: 1 }], withOverride),
    /Price mismatch/,
  );
  assert.strictEqual(
    validateAndPriceItems(
      [{ name: '3 for ₱100 Coolers', variant: 'Purple Taro', price: 100, quantity: 1 }],
      { ...withOverride, allowBasePriceFallback: true },
    ).total,
    100,
  );
  // The label is still validated on the server-priced fast path.
  assert.throws(
    () => validateAndPriceItems(
      [{ name: '3 for ₱100 Coolers', variant: 'Purple Taro, Cookies N Cream, Dark Chocolate, Black Forest', price: 100, quantity: 1 }],
      { trustServerPricedItems: true },
    ),
    /Invalid variant/,
  );
});

test('PayMongo payment status helpers identify paid vs failed sessions', () => {
  assert.strictEqual(hasPaidPayment([{ id: 'pay_1', attributes: { status: 'paid' } }]), true);
  assert.strictEqual(hasPaidPayment([{ id: 'pay_2', attributes: { status: 'failed' } }]), false);
  assert.strictEqual(hasFailedPayment([{ id: 'pay_2', attributes: { status: 'failed' } }]), true);
  assert.strictEqual(
    hasFailedPayment([
      { id: 'pay_2', attributes: { status: 'failed' } },
      { id: 'pay_3', attributes: { status: 'paid' } },
    ]),
    false,
  );
  assert.strictEqual(
    firstPaymentId([
      { id: 'pay_failed', attributes: { status: 'failed' } },
      { id: 'pay_paid', attributes: { status: 'paid' } },
    ]),
    'pay_paid',
  );
});

test('KDS projection excludes unconfirmed GCash and handles invalid timestamps cleanly', () => {
  assert.strictEqual(
    isOrderVisibleInKds({ paymentMethod: 'GCash', paymentStatus: 'AWAITING_PAYMENT' }),
    false,
  );
  assert.strictEqual(
    isOrderVisibleInKds({ paymentMethod: 'GCash', paymentStatus: 'PAYMENT_FAILED' }),
    false,
  );
  assert.strictEqual(
    isOrderVisibleInKds({ paymentMethod: 'GCash', paymentStatus: 'PAID' }),
    true,
  );
  assert.strictEqual(
    isOrderVisibleInKds({ paymentMethod: 'Cash', paymentStatus: 'NOT PAID' }),
    true,
  );
  assert.strictEqual(toIsoTimestamp('not-a-date'), '1970-01-01T00:00:00.000Z');
  const mirror = kdsMirrorDoc('ord1', { customerName: 'Test', timestamp: 'invalid-ts' });
  assert.strictEqual(mirror.timestamp, '1970-01-01T00:00:00.000Z');
});

test('hasMatchingCheckoutSession rejects unbound or mismatched orders', () => {
  assert.strictEqual(hasMatchingCheckoutSession({}, 'cs_paid_1'), false);
  assert.strictEqual(hasMatchingCheckoutSession({ checkoutSessionId: '' }, 'cs_paid_1'), false);
  assert.strictEqual(hasMatchingCheckoutSession({ checkoutSessionId: 'cs_other' }, 'cs_paid_1'), false);
  assert.strictEqual(hasMatchingCheckoutSession({ checkoutSessionId: 'cs_paid_1' }, 'cs_paid_1'), true);
});

// The kiosk can replace a checkout session (expired card dialog, back button,
// a second GCash attempt). A failure event for the replaced session then
// arrives after the new one was handed out, and must not fail the live order.
test('a superseded checkout session cannot fail the live one', () => {
  const order = {
    checkoutSessionId: 'cs_live_2',
    checkoutSessionIds: ['cs_old_1', 'cs_live_2'],
    paymentStatus: 'AWAITING_PAYMENT',
  };
  assert.strictEqual(isLiveCheckoutSession(order, 'cs_live_2'), true);
  assert.strictEqual(isLiveCheckoutSession(order, 'cs_old_1'), false);
  assert.strictEqual(shouldMarkPaymentFailed(order, 'cs_live_2'), true);
  assert.strictEqual(shouldMarkPaymentFailed(order, 'cs_old_1'), false);
});

// Orders written before checkoutSessionId existed only carry the history, so
// the newest attempt cannot be told apart from an older one; any bound session
// still counts, and an unbound one still does not.
test('legacy orders fall back to the session history', () => {
  const legacy = { checkoutSessionIds: ['cs_legacy_1'], paymentStatus: 'AWAITING_PAYMENT' };
  assert.strictEqual(isLiveCheckoutSession(legacy, 'cs_legacy_1'), true);
  assert.strictEqual(isLiveCheckoutSession(legacy, 'cs_other'), false);
  assert.strictEqual(isLiveCheckoutSession({}, 'cs_any'), false);
  assert.strictEqual(isLiveCheckoutSession(undefined, 'cs_any'), false);
  assert.strictEqual(isLiveCheckoutSession(legacy, ''), false);
});

// A terminal payment outcome is final: a redelivered or late failure event must
// not overwrite a paid order, nor re-open one the expiry sweep already closed.
test('terminal payment statuses are never rewritten as failed', () => {
  const live = 'cs_live';
  for (const paymentStatus of ['PAID', 'PAYMENT_EXPIRED']) {
    const order = { checkoutSessionId: live, paymentStatus };
    assert.strictEqual(shouldMarkPaymentFailed(order, live), false, paymentStatus);
  }
  assert.strictEqual(shouldMarkPaymentFailed({ checkoutSessionId: live, paymentStatus: 'PAYMENT_FAILED' }, live), true);
});

// Both callers pass the session id they validated from the provider payload, so
// a future caller that forgets it must fail closed rather than accept any
// failure event for the order.
test('a failure event with no session id fails closed', () => {
  assert.strictEqual(shouldMarkPaymentFailed({ paymentStatus: 'AWAITING_PAYMENT' }, ''), false);
  assert.strictEqual(shouldMarkPaymentFailed({ paymentStatus: 'PAID' }, ''), false);
  assert.strictEqual(shouldMarkPaymentFailed(undefined, 'cs_live'), false);
});

test('projectOrder projects KDS fields and sums item quantities from quantity or qty', () => {
  const { projectOrder } = require('../lib/orders/kds');
  const projected = projectOrder('doc_1', {
    orderId: 'LU-261116-120000',
    customerName: 'Ana',
    customerPhone: '09171234567',
    customerAddress: 'Purok 5',
    lat: 9.02,
    lng: 125.51,
    deliveryFee: '25',
    paymentMethod: 'GCash',
    paymentStatus: 'PAID',
    entryType: 'Kiosk',
    type: 'Delivery',
    status: 'Preparing',
    totalAmount: 258,
    timestamp: '2026-11-16T04:00:00.000Z',
    items: [
      { name: 'Shawarma Wrap', variant: 'Solo', quantity: 2, price: 60 },
      { name: 'Fries', qty: 3, price: 50 },
    ],
  });
  assert.deepStrictEqual(projected, {
    id: 'doc_1',
    orderNumber: 'LU-261116-120000',
    customerName: 'Ana',
    customerPhone: '09171234567',
    customerAddress: 'Purok 5',
    lat: 9.02,
    lng: 125.51,
    deliveryFee: 25,
    paymentMethod: 'GCash',
    paymentStatus: 'PAID',
    entryType: 'Kiosk',
    items: [
      { name: 'Shawarma Wrap', variant: 'Solo', qty: 2, quantity: 2, price: 60 },
      { name: 'Fries', variant: '', qty: 3, quantity: 3, price: 50 },
    ],
    itemsCount: 5,
    total: 258,
    fees: [],
    feesTotal: 0,
    type: 'Delivery',
    status: 'Preparing',
    timestamp: '2026-11-16T04:00:00.000Z',
    sortTime: '2026-11-16T04:00:00.000Z',
  });
});

test('projectOrder carries the manual fees staff added and drops malformed lines', () => {
  const { projectOrder } = require('../lib/orders/kds');
  const base = { orderId: 'LU-1', status: 'Pending', paymentMethod: 'Cash', totalAmount: 235 };
  const projected = projectOrder('doc_2', {
    ...base,
    fees: [{ label: 'Delivery fee', amount: 50 }, { label: '', amount: 10 }, { label: 'Zero', amount: 0 }, null],
    feesTotal: 50,
  });
  assert.deepStrictEqual(projected.fees, [{ label: 'Delivery fee', amount: 50 }]);
  assert.strictEqual(projected.feesTotal, 50);
  assert.strictEqual(projected.total, 235);
});

test('fetchSessionPayments sends Basic auth and handles non-OK responses', async () => {
  const { fetchSessionPayments } = require('../lib/payments/paymongo');
  const origFetch = global.fetch;
  try {
    let seen = null;
    global.fetch = async (url, init) => {
      seen = { url, init };
      return { ok: true, json: async () => ({ data: { attributes: { payments: [{ id: 'pay_9' }] } } }) };
    };
    const payments = await fetchSessionPayments('cs_123', 'dGVzdDo=');
    assert.strictEqual(seen.url, 'https://api.paymongo.com/v2/checkout_sessions/cs_123');
    assert.strictEqual(seen.init.headers.Authorization, 'Basic dGVzdDo=');
    assert.deepStrictEqual(payments, [{ id: 'pay_9' }]);

    global.fetch = async () => ({ ok: false });
    assert.strictEqual(await fetchSessionPayments('cs_123', 'dGVzdDo='), null);
  } finally {
    global.fetch = origFetch;
  }
});

test('clampOrdersLimit bounds caller limits to [1, 200] with default 200', () => {
  assert.strictEqual(clampOrdersLimit(undefined), 200);
  assert.strictEqual(clampOrdersLimit(0), 200);
  assert.strictEqual(clampOrdersLimit(-5), 200);
  assert.strictEqual(clampOrdersLimit(1.5), 200);
  assert.strictEqual(clampOrdersLimit('abc'), 200);
  assert.strictEqual(clampOrdersLimit(50), 50);
  assert.strictEqual(clampOrdersLimit(500), 200);
});

test('hasPaidPaymentForAmount rejects partial or missing payment amounts', () => {
  const paid500 = [{ id: 'pay_1', attributes: { status: 'paid', amount: 50000, currency: 'PHP' } }];
  assert.strictEqual(paidPaymentAmountCentavos(paid500), 50000);
  assert.strictEqual(hasPaidPaymentForAmount(paid500, 500), true);
  assert.strictEqual(hasPaidPaymentForAmount(paid500, 501), false);
  assert.strictEqual(hasPaidPaymentForAmount([{ id: 'pay_2', attributes: { status: 'paid', amount: 2000 } }], 500), false);
  assert.strictEqual(hasPaidPaymentForAmount([{ id: 'pay_3', attributes: { status: 'paid' } }], 500), false);
});

test('verifyPaymongoSignature fails closed when the HMAC secret is unset', () => {
  const nowSec = 1700000050;
  assert.strictEqual(verifyPaymongoSignature('not-a-valid-header', '{}', undefined, nowSec), false);
  assert.strictEqual(verifyPaymongoSignature(`t=1700000000,li=${'a'.repeat(64)}`, '{}', undefined, nowSec), false);
  assert.strictEqual(verifyPaymongoSignature(`t=1700000000,li=${'a'.repeat(64)}`, '{}', undefined, 1700000500), false);
});

test('shouldNotifyKitchen holds unpaid GCash orders and skips cancelled orders', () => {
  assert.strictEqual(shouldNotifyKitchen(undefined, { paymentMethod: 'Cash', paymentStatus: 'NOT PAID' }), true);
  assert.strictEqual(shouldNotifyKitchen(undefined, { paymentMethod: 'GCash', paymentStatus: 'AWAITING_PAYMENT' }), false);
  assert.strictEqual(
    shouldNotifyKitchen(
      { paymentMethod: 'GCash', paymentStatus: 'AWAITING_PAYMENT' },
      { paymentMethod: 'GCash', paymentStatus: 'PAID' },
    ),
    true,
  );
  assert.strictEqual(
    shouldNotifyKitchen(
      { paymentMethod: 'GCash', paymentStatus: 'AWAITING_PAYMENT', status: 'Cancelled' },
      { paymentMethod: 'GCash', paymentStatus: 'PAID', status: 'Cancelled' },
    ),
    false,
  );
  assert.strictEqual(
    shouldNotifyKitchen(
      { paymentMethod: 'GCash', paymentStatus: 'PAID' },
      { paymentMethod: 'GCash', paymentStatus: 'PAID', status: 'Preparing' },
    ),
    false,
  );
});

test('validateAndPriceItems rejects downgraded prices on single-price coolers', () => {
  assert.throws(
    () => validateAndPriceItems([{ name: 'Leche Flan', variant: '', price: 20, quantity: 1 }]),
    /Price mismatch/,
  );
  assert.strictEqual(
    validateAndPriceItems([{ name: 'Leche Flan', variant: '', price: 39, quantity: 1 }]).total,
    39,
  );
  assert.strictEqual(
    validateAndPriceItems([{ name: 'Luna Leche Flan', variant: '', price: 20, quantity: 1 }]).total,
    20,
  );
});

test('idempotentOrderDocId produces stable alphanumeric Firestore doc IDs', () => {
  const a = idempotentOrderDocId('key-abc-12345678');
  const b = idempotentOrderDocId('key-abc-12345678');
  const c = idempotentOrderDocId('key-xyz-87654321');
  assert.strictEqual(a, b);
  assert.notStrictEqual(a, c);
  assert.match(a, /^[A-Za-z0-9]{1,64}$/);
});

test('validateAndPriceItems rejects prototype keys cleanly with invalid-argument', () => {
  assert.throws(
    () => validateAndPriceItems([{ name: 'toString', price: 0, quantity: 1 }]),
    (err) => err && err.code === 'invalid-argument',
  );
  assert.throws(
    () => validateAndPriceItems([{ name: 'constructor', price: 0, quantity: 1 }]),
    (err) => err && err.code === 'invalid-argument',
  );
});

test('hasMatchingCheckoutSession reconciles both primary and historical checkoutSessionIds', () => {
  const order = { checkoutSessionId: 'cs_latest', checkoutSessionIds: ['cs_first', 'cs_latest'] };
  assert.strictEqual(hasMatchingCheckoutSession(order, 'cs_latest'), true);
  assert.strictEqual(hasMatchingCheckoutSession(order, 'cs_first'), true);
  assert.strictEqual(hasMatchingCheckoutSession(order, 'cs_other'), false);
});

test('hasMatchingCheckoutSession never evicts the original session a customer may pay on', () => {
  // After enough retries the bounded recent-session list rotates the first
  // session out; paying that original URL must still mark the order PAID.
  const rotated = {
    checkoutSessionId: 'cs_sixth',
    checkoutSessionIds: ['cs_second', 'cs_third', 'cs_fourth', 'cs_fifth', 'cs_sixth'],
    initialCheckoutSessionId: 'cs_first',
  };
  assert.strictEqual(hasMatchingCheckoutSession(rotated, 'cs_first'), true);
  assert.strictEqual(hasMatchingCheckoutSession(rotated, 'cs_sixth'), true);
  assert.strictEqual(hasMatchingCheckoutSession(rotated, 'cs_foreign'), false);
});

test('fetchCheckoutSessionDetailed distinguishes 404 from transient 5xx errors', async () => {
  const origFetch = global.fetch;
  try {
    global.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
    const notFound = await fetchCheckoutSessionDetailed('cs_missing', 'auth');
    assert.strictEqual(notFound.status, 'not_found');

    global.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    const transient = await fetchCheckoutSessionDetailed('cs_err', 'auth');
    assert.strictEqual(transient.status, 'transient_error');

    // 401/403 (rotated/revoked PAYMONGO_SECRET_KEY) is permanent config rot,
    // not a transient blip (P2-4): webhook retries must not bounce forever
    // with no reconciliation record.
    global.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
    const auth = await fetchCheckoutSessionDetailed('cs_rotated', 'auth');
    assert.strictEqual(auth.status, 'auth_error');

    global.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
    const forbidden = await fetchCheckoutSessionDetailed('cs_forbidden', 'auth');
    assert.strictEqual(forbidden.status, 'auth_error');
  } finally {
    global.fetch = origFetch;
  }
});

test('isAllowedStatusTransition blocks illegal terminal transitions', () => {
  assert.strictEqual(isAllowedStatusTransition('Pending', 'Preparing'), true);
  assert.strictEqual(isAllowedStatusTransition('Preparing', 'Ready'), true);
  assert.strictEqual(isAllowedStatusTransition('Ready', 'Completed'), true);
  assert.strictEqual(isAllowedStatusTransition('Pending', 'Cancelled'), true);
  assert.strictEqual(isAllowedStatusTransition('Cancelled', 'Pending'), false);
  assert.strictEqual(isAllowedStatusTransition('Completed', 'Cancelled'), false);
  assert.strictEqual(isAllowedStatusTransition('Completed', 'Completed'), true);
  assert.strictEqual(isAllowedStatusTransition('Cancelled', 'Cancelled'), true);
});

test('safeDateLabel rejects slash/malformed dateLabels to avoid Firestore path errors', () => {
  assert.strictEqual(safeDateLabel('2026-11-21'), '2026-11-21');
  assert.strictEqual(safeDateLabel('2026/11/21'), 'unknown');
  assert.strictEqual(safeDateLabel('../bad'), 'unknown');
  assert.strictEqual(safeDateLabel(undefined), 'unknown');
  assert.strictEqual(safeDateLabel('2026-02-31'), 'unknown');
  assert.strictEqual(safeDateLabel('2026-13-45'), 'unknown');
});

test('extractPaymongoWebhookEvent parses real JSON:API envelope and legacy flat shape', () => {
  assert.deepStrictEqual(
    extractPaymongoWebhookEvent({
      data: {
        id: 'evt_123',
        type: 'event',
        attributes: {
          type: 'checkout_session.payment.paid',
          data: { id: 'cs_live_abc123' },
        },
      },
    }),
    { type: 'checkout_session.payment.paid', sessionId: 'cs_live_abc123' },
  );
  assert.deepStrictEqual(
    extractPaymongoWebhookEvent({
      data: {
        type: 'checkout_session.payment.failed',
        data: { id: 'cs_flat_456' },
      },
    }),
    { type: 'checkout_session.payment.failed', sessionId: 'cs_flat_456' },
  );
  assert.strictEqual(extractPaymongoWebhookEvent({ data: { type: 'event' } }), null);
  assert.strictEqual(extractPaymongoWebhookEvent(null), null);
});

test('orderPayloadFingerprint is deterministic and detects payload tampering', () => {
  const base = {
    type: 'Pickup',
    paymentMethod: 'GCash',
    customerName: 'Ana',
    customerPhone: '09171234567',
    customerAddress: 'Pickup',
    items: [{ name: 'Classic Lemonade', variant: '', price: 49, quantity: 2 }],
  };
  assert.strictEqual(orderPayloadFingerprint(base), orderPayloadFingerprint({ ...base }));
  assert.notStrictEqual(
    orderPayloadFingerprint(base),
    orderPayloadFingerprint({ ...base, customerName: 'Mallory' }),
  );
  assert.notStrictEqual(
    orderPayloadFingerprint(base),
    orderPayloadFingerprint({ ...base, paymentMethod: 'Cash' }),
  );
  assert.notStrictEqual(
    orderPayloadFingerprint({ ...base, type: 'Delivery', lat: 9.02, lng: 125.51 }),
    orderPayloadFingerprint({ ...base, type: 'Delivery', lat: 9.03, lng: 125.52 }),
  );
  assert.notStrictEqual(
    orderPayloadFingerprint({ ...base, entryType: 'Kiosk' }),
    orderPayloadFingerprint({ ...base, entryType: 'Staff' }),
  );
  const currentKiosk = orderPayloadFingerprint({ ...base, entryType: 'Kiosk' });
  const legacy = legacyOrderPayloadFingerprint(base);
  assert.strictEqual(
    matchesIdempotencyHash({ idempotencyHash: legacy, entryType: 'Kiosk' }, currentKiosk, legacy, 'Kiosk'),
    true,
  );
  assert.strictEqual(
    matchesIdempotencyHash({ idempotencyHash: legacy, entryType: 'Kiosk' }, currentKiosk, legacy, 'Staff'),
    false,
  );
});

test('idempotent retry that only edits contact details still matches the same order', () => {
  // Regression: a committed-but-unacknowledged submit retried after the
  // customer fixes a name/address typo reused the idempotency key, missed
  // the full-payload hash, cleared the key and placed a DUPLICATE order.
  const submitted = {
    entryType: 'Kiosk',
    type: 'Delivery',
    paymentMethod: 'Cash',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: '12 Mango St',
    lat: 9.02,
    lng: 125.51,
    items: [{ name: 'Classic Lemonade', variant: '', price: 49, quantity: 2 }],
    fees: [],
  };
  const existing = {
    idempotencyHash: orderPayloadFingerprint(submitted),
    entryType: 'Kiosk',
    type: 'Delivery',
    paymentMethod: 'Cash',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: '12 Mango St',
    lat: 9.02,
    lng: 125.51,
    items: [{ name: 'Classic Lemonade', variant: '', price: 49, quantity: 2 }],
    fees: [],
  };
  const retry = { ...submitted, customerName: 'Ana Reyes Santos', customerAddress: '12 Mango St near 7/11' };
  assert.strictEqual(
    matchesIdempotencyHash(existing, orderPayloadFingerprint(retry), legacyOrderPayloadFingerprint(retry), 'Kiosk'),
    false,
    'full hash alone misses a contact-only edit (the original bug)',
  );
  assert.strictEqual(
    orderIdentityFingerprint(retry),
    orderIdentityFingerprint(submitted),
    'identity fingerprint ignores contact details',
  );
  assert.strictEqual(
    matchesIdempotentOrder(
      existing,
      orderPayloadFingerprint(retry),
      legacyOrderPayloadFingerprint(retry),
      'Kiosk',
      orderIdentityFingerprint(retry),
    ),
    true,
    'contact-only edit dedupes instead of duplicating',
  );
  // A genuinely different cart under the same key must still be rejected.
  const differentCart = { ...submitted, items: [{ name: 'Classic Lemonade', variant: '', price: 49, quantity: 3 }] };
  assert.strictEqual(
    matchesIdempotentOrder(
      existing,
      orderPayloadFingerprint(differentCart),
      legacyOrderPayloadFingerprint(differentCart),
      'Kiosk',
      orderIdentityFingerprint(differentCart),
    ),
    false,
  );
  const differentMethod = { ...submitted, paymentMethod: 'GCash' };
  assert.strictEqual(
    matchesIdempotentOrder(
      existing,
      orderPayloadFingerprint(differentMethod),
      legacyOrderPayloadFingerprint(differentMethod),
      'Kiosk',
      orderIdentityFingerprint(differentMethod),
    ),
    false,
  );
  const staffRetry = { ...submitted, entryType: 'Staff' };
  assert.strictEqual(
    matchesIdempotentOrder(
      existing,
      orderPayloadFingerprint(staffRetry),
      legacyOrderPayloadFingerprint(staffRetry),
      'Staff',
      orderIdentityFingerprint(staffRetry),
    ),
    false,
    'entryType is part of order identity',
  );
});

test('idempotent retry with stale prices or fees still matches the same order', () => {
  // Regression: a committed-but-unacknowledged submit retried after staff
  // edited a live price (or a Cash fee) carried stale client prices. Every
  // seeded fingerprint included prices/fees, so the retry missed dedupe,
  // fell through to live re-pricing (Price mismatch), the client cleared
  // the key, and the next tap placed a DUPLICATE order.
  const submitted = {
    entryType: 'Kiosk',
    type: 'Pickup',
    paymentMethod: 'Cash',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: 'Pickup',
    items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 1 }],
    fees: [],
  };
  const existing = {
    idempotencyHash: orderPayloadFingerprint(submitted),
    entryType: 'Kiosk',
    type: 'Pickup',
    paymentMethod: 'Cash',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: 'Pickup',
    items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 1 }],
    fees: [],
  };
  // Staff repriced Solo 60 -> 65 after the commit; the retry still carries
  // the pre-edit client price and the same idempotency key.
  const stalePrice = { ...submitted, items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 65, quantity: 1 }] };
  assert.strictEqual(
    orderIdentityFingerprint(stalePrice) === orderIdentityFingerprint(submitted),
    false,
    'identity fingerprint still includes prices, so the stale retry needs the cart fingerprint',
  );
  assert.strictEqual(
    orderCartFingerprint(stalePrice),
    orderCartFingerprint(submitted),
    'cart fingerprint ignores item prices',
  );
  assert.strictEqual(
    matchesIdempotentOrder(
      existing,
      orderPayloadFingerprint(stalePrice),
      legacyOrderPayloadFingerprint(stalePrice),
      'Kiosk',
      orderIdentityFingerprint(stalePrice),
      orderCartFingerprint(stalePrice),
    ),
    true,
    'stale-price retry dedupes to the stored order instead of duplicating',
  );
  // Fees: a staff Cash order whose fee was edited after commit. The stored
  // fee wins; the retry still dedupes.
  const feeSubmitted = { ...submitted, entryType: 'Staff', type: 'Walk-In', customerAddress: 'Walk-In', fees: [{ label: 'Delivery', amount: 50 }] };
  const feeExisting = {
    idempotencyHash: orderPayloadFingerprint(feeSubmitted),
    entryType: 'Staff',
    type: 'Walk-In',
    paymentMethod: 'Cash',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: 'Walk-In',
    items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 1 }],
    fees: [{ label: 'Delivery', amount: 50 }],
  };
  const staleFee = { ...feeSubmitted, fees: [{ label: 'Delivery', amount: 80 }] };
  assert.strictEqual(
    orderCartFingerprint(staleFee),
    orderCartFingerprint(feeSubmitted),
    'cart fingerprint ignores fee amounts',
  );
  assert.strictEqual(
    matchesIdempotentOrder(
      feeExisting,
      orderPayloadFingerprint(staleFee),
      legacyOrderPayloadFingerprint(staleFee),
      'Staff',
      orderIdentityFingerprint(staleFee),
      orderCartFingerprint(staleFee),
    ),
    true,
    'stale-fee retry dedupes to the stored order',
  );
  // Negative controls: a genuinely different cart or a different payment
  // method still must NOT dedupe even with stale prices. (Moved-pin retries
  // now dedupe — see the fulfilment-correction test above.)
  const differentQty = { ...stalePrice, items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 65, quantity: 2 }] };
  assert.strictEqual(
    matchesIdempotentOrder(
      existing,
      orderPayloadFingerprint(differentQty),
      legacyOrderPayloadFingerprint(differentQty),
      'Kiosk',
      orderIdentityFingerprint(differentQty),
      orderCartFingerprint(differentQty),
    ),
    false,
    'quantity is part of cart identity',
  );
  const differentMethod = { ...stalePrice, paymentMethod: 'GCash' };
  assert.strictEqual(
    matchesIdempotentOrder(
      existing,
      orderPayloadFingerprint(differentMethod),
      legacyOrderPayloadFingerprint(differentMethod),
      'Kiosk',
      orderIdentityFingerprint(differentMethod),
      orderCartFingerprint(differentMethod),
    ),
    false,
    'payment method is part of cart identity',
  );
  const movedPin = { ...submitted, type: 'Delivery', customerAddress: '12 Mango St', lat: 9.03, lng: 125.52, items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 65, quantity: 1 }] };
  const deliveryExisting = { ...existing, type: 'Delivery', customerAddress: '12 Mango St', lat: 9.02, lng: 125.51 };
  assert.strictEqual(
    matchesIdempotentOrder(
      deliveryExisting,
      orderPayloadFingerprint(movedPin),
      legacyOrderPayloadFingerprint(movedPin),
      'Kiosk',
      orderIdentityFingerprint(movedPin),
      orderCartFingerprint(movedPin),
    ),
    true,
    'moved pin is a fulfilment correction and dedupes (audit F1)',
  );
  // Without an incoming cart hash the matcher keeps the old strict
  // behavior (price/fee edits do not dedupe).
  assert.strictEqual(
    matchesIdempotentOrder(
      existing,
      orderPayloadFingerprint(stalePrice),
      legacyOrderPayloadFingerprint(stalePrice),
      'Kiosk',
      orderIdentityFingerprint(stalePrice),
    ),
    false,
    'cart hash is opt-in; omitting it preserves the strict identity check',
  );
});

test('idempotent retry that corrects fulfilment (type change or moved pin) still matches the same order', () => {
  // Audit F1: a committed-but-unacknowledged submit retried after the
  // customer fixes the order type (Pickup <-> Delivery) or nudges the map
  // pin reused the idempotency key, but both dedupe fingerprints included
  // type/lat/lng, so the server threw already-exists, the client cleared
  // its key, and the next tap placed a SECOND live order. Fulfilment
  // fields are now blanked out of both fingerprints; the Pending-only
  // correction write persists the fix instead.
  const submitted = {
    entryType: 'Kiosk',
    type: 'Delivery',
    paymentMethod: 'Cash',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: '12 Mango St',
    lat: 9.02,
    lng: 125.51,
    items: [{ name: 'Classic Lemonade', variant: '', price: 49, quantity: 2 }],
    fees: [],
  };
  const existing = {
    idempotencyHash: orderPayloadFingerprint(submitted),
    entryType: 'Kiosk',
    type: 'Delivery',
    paymentMethod: 'Cash',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: '12 Mango St',
    lat: 9.02,
    lng: 125.51,
    items: [{ name: 'Classic Lemonade', variant: '', price: 49, quantity: 2 }],
    fees: [],
  };
  // Type correction: Delivery -> Pickup (address/lat/lng become nulls).
  const typeRetry = { ...submitted, type: 'Pickup', customerAddress: 'Pickup', lat: null, lng: null };
  assert.strictEqual(
    matchesIdempotentOrder(
      existing,
      orderPayloadFingerprint(typeRetry),
      legacyOrderPayloadFingerprint(typeRetry),
      'Kiosk',
      orderIdentityFingerprint(typeRetry),
      orderCartFingerprint(typeRetry),
    ),
    true,
    'order-type correction dedupes to the committed order instead of duplicating it',
  );
  // Pin correction: same type, moved pin + edited address text.
  const pinRetry = { ...submitted, customerAddress: '55 New Rd', lat: 9.05, lng: 125.55 };
  assert.strictEqual(
    matchesIdempotentOrder(
      existing,
      orderPayloadFingerprint(pinRetry),
      legacyOrderPayloadFingerprint(pinRetry),
      'Kiosk',
      orderIdentityFingerprint(pinRetry),
      orderCartFingerprint(pinRetry),
    ),
    true,
    'moved-pin correction dedupes to the committed order instead of duplicating it',
  );
  // Payment method is still part of identity: a Cash -> GCash switch under
  // the same key must not collapse into the Cash order.
  const methodRetry = { ...submitted, paymentMethod: 'GCash' };
  assert.strictEqual(
    matchesIdempotentOrder(
      existing,
      orderPayloadFingerprint(methodRetry),
      legacyOrderPayloadFingerprint(methodRetry),
      'Kiosk',
      orderIdentityFingerprint(methodRetry),
      orderCartFingerprint(methodRetry),
    ),
    false,
    'payment method is not a fulfilment correction and still rejects',
  );

  // The Pending-only correction write persists type/address/pin/distance...
  assert.strictEqual(
    fulfilmentChanged(existing, { type: 'Pickup', customerAddress: 'Pickup', lat: null, lng: null }),
    true,
  );
  const correction = buildPendingCorrectionWrite({
    existing: { ...existing, status: 'Pending' },
    status: 'Pending',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: 'Pickup',
    type: 'Pickup',
    lat: null,
    lng: null,
    totalDistance: 0,
  });
  assert.ok(correction, 'Pending fulfilment correction produces a write');
  assert.strictEqual(correction.orderPatch.type, 'Pickup');
  assert.strictEqual(correction.orderPatch.customerAddress, 'Pickup');
  assert.strictEqual(correction.orderPatch.lat, null);
  assert.strictEqual(correction.merged.type, 'Pickup');
  // ...but never once the kitchen has started.
  assert.strictEqual(
    buildPendingCorrectionWrite({
      existing: { ...existing, status: 'Preparing' },
      status: 'Preparing',
      customerName: 'Ana Reyes',
      customerPhone: '09171234567',
      customerAddress: 'Pickup',
      type: 'Pickup',
      lat: null,
      lng: null,
      totalDistance: 0,
    }),
    null,
    'no correction write past Pending',
  );
  // And an unchanged retry produces no write at all.
  assert.strictEqual(
    buildPendingCorrectionWrite({
      existing: { ...existing, status: 'Pending' },
      status: 'Pending',
      customerName: 'Ana Reyes',
      customerPhone: '09171234567',
      customerAddress: '12 Mango St',
      type: 'Delivery',
      lat: 9.02,
      lng: 125.51,
      totalDistance: 3.5,
    }),
    null,
    'unchanged retry produces no correction write',
  );

  // Staff POS paymentStatus is type-derived (Walk-In/Others ring up PAID):
  // a correction crossing that boundary recomputes it instead of leaving a
  // stale PAID/NOT PAID behind (D3). Kiosk corrections never touch it.
  const staffPos = buildPendingCorrectionWrite({
    existing: { ...existing, entryType: 'Staff', type: 'Walk-In', paymentStatus: 'PAID', paymentMethod: 'Cash', customerAddress: 'Walk-In', lat: null, lng: null, status: 'Pending' },
    status: 'Pending',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: 'Pickup',
    type: 'Pickup',
    lat: null,
    lng: null,
    totalDistance: 0,
  });
  assert.ok(staffPos, 'staff Walk-In -> Pickup correction produces a write');
  assert.strictEqual(staffPos.orderPatch.paymentStatus, 'NOT PAID', 'leaving POS un-pays the corrected order');
  const staffPickup = buildPendingCorrectionWrite({
    existing: { ...existing, entryType: 'Staff', type: 'Pickup', paymentStatus: 'NOT PAID', paymentMethod: 'Cash', customerAddress: 'Pickup', lat: null, lng: null, status: 'Pending' },
    status: 'Pending',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: 'Walk-In',
    type: 'Walk-In',
    lat: null,
    lng: null,
    totalDistance: 0,
  });
  assert.ok(staffPickup, 'staff Pickup -> Walk-In correction produces a write');
  assert.strictEqual(staffPickup.orderPatch.paymentStatus, 'PAID', 'entering POS marks the corrected order PAID');
  const kioskCorrection = buildPendingCorrectionWrite({
    existing: { ...existing, status: 'Pending' },
    status: 'Pending',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: 'Pickup',
    type: 'Pickup',
    lat: null,
    lng: null,
    totalDistance: 0,
  });
  assert.ok(kioskCorrection, 'kiosk correction produces a write');
  assert.strictEqual('paymentStatus' in kioskCorrection.orderPatch, false, 'kiosk corrections never rewrite paymentStatus');

  // D7: within one side of the POS boundary the stored paymentStatus is
  // settlement truth. A staff GCash order already PAID via PayMongo must
  // keep PAID through a Pickup -> Delivery pin correction (no demotion to
  // AWAITING_PAYMENT, which would also drop it from KDS visibility), and a
  // POS PAID stays PAID on Walk-In -> Others.
  const settledGcash = buildPendingCorrectionWrite({
    existing: { ...existing, entryType: 'Staff', type: 'Pickup', paymentStatus: 'PAID', paymentMethod: 'GCash', customerAddress: 'Pickup', lat: null, lng: null, status: 'Pending' },
    status: 'Pending',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: '12 Mango St',
    type: 'Delivery',
    lat: 9.02,
    lng: 125.51,
    totalDistance: 3.5,
  });
  assert.ok(settledGcash, 'settled GCash pin correction produces a write');
  assert.strictEqual('paymentStatus' in settledGcash.orderPatch, false, 'no boundary crossed: settled PAID is never demoted');
  assert.strictEqual(settledGcash.merged.paymentStatus, 'PAID');
  const posStay = buildPendingCorrectionWrite({
    existing: { ...existing, entryType: 'Staff', type: 'Walk-In', paymentStatus: 'PAID', paymentMethod: 'Cash', customerAddress: 'Walk-In', lat: null, lng: null, status: 'Pending' },
    status: 'Pending',
    customerName: 'Ana Reyes',
    customerPhone: '09171234567',
    customerAddress: 'Others',
    type: 'Others',
    lat: null,
    lng: null,
    totalDistance: 0,
  });
  assert.ok(posStay, 'Walk-In -> Others correction produces a write');
  assert.strictEqual('paymentStatus' in posStay.orderPatch, false, 'both sides are POS: PAID is preserved untouched');
  assert.strictEqual(posStay.merged.paymentStatus, 'PAID');
});

test('clientIpFromRequest uses rightmost x-forwarded-for hop and falls back to rawRequest.ip', () => {
  assert.strictEqual(clientIpFromRequest({ ip: '1.2.3.4' }), '1.2.3.4');
  assert.strictEqual(
    clientIpFromRequest({ ip: '1.1.1.1', headers: { 'x-forwarded-for': 'spoofed.1.2.3, 203.0.113.9' } }),
    '203.0.113.9',
  );
  assert.strictEqual(clientIpFromRequest({}), '');
});

test('isOrderVisibleInKds and isCountableOrder require PAID allowlist for GCash', () => {
  assert.strictEqual(isOrderVisibleInKds({ paymentMethod: 'gcash', paymentStatus: 'AWAITING_PAYMENT' }), false);
  assert.strictEqual(isOrderVisibleInKds({ paymentMethod: 'GCash', paymentStatus: 'NOT PAID' }), false);
  assert.strictEqual(isOrderVisibleInKds({ paymentMethod: 'gcash', paymentStatus: '' }), false);
  assert.strictEqual(isOrderVisibleInKds({ paymentMethod: 'gcash', paymentStatus: 'PAID' }), true);
  assert.strictEqual(isOrderVisibleInKds({ paymentMethod: 'Cash', paymentStatus: 'NOT PAID' }), true);

  assert.strictEqual(isCountableOrder({ status: 'Pending', paymentMethod: 'GCash', paymentStatus: 'NOT PAID' }), false);
  assert.strictEqual(isCountableOrder({ status: 'Pending', paymentMethod: 'gcash', paymentStatus: 'PAID' }), true);
  assert.strictEqual(isCountableOrder({ status: 'Cancelled', paymentMethod: 'Cash', paymentStatus: 'PAID' }), false);
});

test('formatPaymentConfirmedMessage escapes MarkdownV2 punctuation in cancelled-order refund alerts', () => {
  const cancelledMsg = formatPaymentConfirmedMessage(
    { orderId: 'LU-123', customerName: 'Ana', totalAmount: 99, type: 'Delivery', status: 'Cancelled' },
    'LU-123',
    '11/21/2026, 5:00:00 PM',
  );
  assert.match(cancelledMsg, /PAYMENT RECEIVED FOR CANCELLED ORDER/);
  assert.match(cancelledMsg, /review for refund\\\./);
  assert.ok(!/(?<!\\)\./.test(cancelledMsg), 'no unescaped MarkdownV2 period');

  const normalMsg = formatPaymentConfirmedMessage(
    { orderId: 'LU-124', customerName: 'Ana', totalAmount: 99, type: 'Pickup', status: 'Pending' },
    'LU-124',
    '11/21/2026, 5:00:00 PM',
  );
  assert.match(normalMsg, /PAYMENT CONFIRMED/);
});

test('fetchCheckoutSessionDetailed URL-encodes sessionId in request path', async () => {
  const origFetch = global.fetch;
  let capturedUrl = '';
  try {
    global.fetch = async (url) => {
      capturedUrl = String(url);
      return { ok: false, status: 404, json: async () => ({}) };
    };
    await fetchCheckoutSessionDetailed('cs_test/../evil', 'auth');
    assert.strictEqual(
      capturedUrl,
      'https://api.paymongo.com/v2/checkout_sessions/cs_test%2F..%2Fevil',
    );
  } finally {
    global.fetch = origFetch;
  }
});

test('markOrderPaidOnce and markOrderPaymentFailed stay truthful across Firestore transaction contention retries', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  try {
    const snapshots = [
      { exists: true, data: () => ({ paymentStatus: 'AWAITING_PAYMENT', checkoutSessionId: 'cs_live', totalAmount: 100 }) },
      { exists: true, data: () => ({ paymentStatus: 'PAID', checkoutSessionId: 'cs_live', totalAmount: 100 }) },
    ];
    let attempt = 0;
    firestoreMod.getFirestore = () => ({
      async runTransaction(fn) {
        let lastResult;
        while (attempt < snapshots.length) {
          const snap = snapshots[attempt++];
          lastResult = await fn({
            get: async () => snap,
            set() {},
            update() {},
          });
        }
        return lastResult;
      },
    });

    const paidResult = await markOrderPaidOnce({ id: 'ord_1' }, 'pay_1', '', 'cs_live', 10000);
    assert.deepStrictEqual(paidResult, { transitioned: false, alreadyPaid: true });

    attempt = 0;
    const failedResult = await markOrderPaymentFailed({ id: 'ord_1' }, 'cs_live');
    assert.deepStrictEqual(failedResult, { updated: false, paymentStatus: 'PAID' });
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('a verified payment for a missing order is refused out loud, not silently', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const ff = require('firebase-functions');
  const origGetFirestore = firestoreMod.getFirestore;
  const origWarn = ff.logger.warn;
  const warnings = [];
  ff.logger.warn = (...args) => warnings.push(args.join(' '));
  try {
    firestoreMod.getFirestore = () => ({
      runTransaction: (fn) => fn({ get: async () => ({ exists: false }), set() {}, update() {} }),
    });

    const result = await markOrderPaidOnce({ id: 'ord_ghost' }, 'pay_1', '', 'cs_live', 5000);

    assert.deepStrictEqual(result, { transitioned: false, alreadyPaid: false });
    assert.equal(warnings.length, 1, 'the rejection is reported once');
    assert.match(warnings[0], /Refusing to mark order ord_ghost PAID: order document does not exist/);
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
    ff.logger.warn = origWarn;
  }
});

test('persistCheckoutSession returns the winning attempt session after a transaction contention retry', async () => {
  const { persistCheckoutSession } = require('../lib/payments/create_checkout');
  const nowMs = 1_700_000_000_000;
  const snapshots = [
    {
      exists: true,
      data: () => ({
        paymentMethod: 'GCash',
        status: 'Pending',
        paymentStatus: 'AWAITING_PAYMENT',
        checkoutSessionId: 'cs_old',
        checkoutUrl: 'https://checkout.paymongo.com/cs_old',
        checkoutCreatedAt: nowMs - 10_000,
      }),
    },
    {
      exists: true,
      data: () => ({
        paymentMethod: 'GCash',
        status: 'Pending',
        paymentStatus: 'PAYMENT_FAILED',
        checkoutSessionId: 'cs_old',
        checkoutUrl: 'https://checkout.paymongo.com/cs_old',
        checkoutCreatedAt: nowMs - 10_000,
      }),
    },
  ];

  let attempt = 0;
  let lastWritten = null;
  const fakeDb = {
    async runTransaction(fn) {
      let lastResult;
      while (attempt < snapshots.length) {
        const snap = snapshots[attempt++];
        lastResult = await fn({
          get: async () => snap,
          set(_ref, payload) {
            lastWritten = payload;
          },
        });
      }
      return lastResult;
    },
  };

  const result = await persistCheckoutSession(
    fakeDb,
    { id: 'ord_retry' },
    { sessionId: 'cs_new', checkoutUrl: 'https://checkout.paymongo.com/cs_new' },
    150,
    nowMs,
  );

  assert.deepStrictEqual(result, {
    sessionId: 'cs_new',
    checkoutUrl: 'https://checkout.paymongo.com/cs_new',
  });
  assert.strictEqual(lastWritten.checkoutSessionId, 'cs_new');
  assert.strictEqual(lastWritten.checkoutUrl, 'https://checkout.paymongo.com/cs_new');
});

test('paymongoAuthHeader trims secret whitespace and rejects whitespace-only secret', () => {
  const { paymongoAuthHeader } = require('../lib/payments/paymongo');
  const { paymongoSecret } = require('../lib/secrets');
  const orig = paymongoSecret.value;
  try {
    paymongoSecret.value = () => 'sk_test_abc123\n';
    assert.strictEqual(
      paymongoAuthHeader(true),
      Buffer.from('sk_test_abc123:').toString('base64'),
    );
    paymongoSecret.value = () => '   \n';
    assert.throws(() => paymongoAuthHeader(true), /Payment service not configured/);
  } finally {
    paymongoSecret.value = orig;
  }
});

test('getMapTilerStaticMapUrl trims and URL-encodes the API key', () => {
  const { getMapTilerStaticMapUrl } = require('../lib/orders/send_notification');
  const url = getMapTilerStaticMapUrl(9.02, 125.51, 'key+with spaces\n');
  assert.ok(url.includes('key=key%2Bwith%20spaces&'), `unexpected url: ${url}`);
});

test('assertOrderCheckoutEligible and persistCheckoutSession reject Completed and PAYMENT_EXPIRED orders', async () => {
  const { assertOrderCheckoutEligible, persistCheckoutSession } = require('../lib/payments/create_checkout');

  assert.doesNotThrow(() =>
    assertOrderCheckoutEligible({ paymentMethod: 'GCash', status: 'Pending', paymentStatus: 'AWAITING_PAYMENT' }),
  );
  assert.doesNotThrow(() =>
    assertOrderCheckoutEligible({ paymentMethod: 'GCash', status: 'Pending', paymentStatus: 'PAYMENT_FAILED' }),
  );
  assert.throws(
    () => assertOrderCheckoutEligible({ paymentMethod: 'GCash', status: 'Completed', paymentStatus: 'AWAITING_PAYMENT' }),
    /Order is already completed/,
  );
  assert.throws(
    () => assertOrderCheckoutEligible({ paymentMethod: 'GCash', status: 'Pending', paymentStatus: 'PAYMENT_EXPIRED' }),
    /Order payment session has expired/,
  );

  for (const [label, orderData, pattern] of [
    ['PAYMENT_EXPIRED', { paymentMethod: 'GCash', status: 'Pending', paymentStatus: 'PAYMENT_EXPIRED' }, /Order payment session has expired/],
    ['Completed', { paymentMethod: 'GCash', status: 'Completed', paymentStatus: 'AWAITING_PAYMENT' }, /Order is already completed/],
    ['Cancelled', { paymentMethod: 'GCash', status: 'Cancelled', paymentStatus: 'AWAITING_PAYMENT' }, /Order is cancelled/],
  ]) {
    let wrote = false;
    const fakeDb = {
      async runTransaction(fn) {
        return fn({
          get: async () => ({
            exists: true,
            data: () => orderData,
          }),
          set() {
            wrote = true;
          },
        });
      },
    };
    await assert.rejects(
      persistCheckoutSession(
        fakeDb,
        { id: `ord_${label}` },
        { sessionId: 'cs_new', checkoutUrl: 'https://checkout.paymongo.com/cs_new' },
        150,
      ),
      pattern,
    );
    assert.strictEqual(wrote, false, `persistCheckoutSession should not write for ${label}`);
  }
});

test('isOrderAlreadyPaid detects a paid GCash order outside the session-reuse window (audit F2)', () => {
  // Audit F2: after the 45-minute reuse window, createCheckoutSession threw
  // failed-precondition for a PAID order and the GCash page bounced the
  // paying customer back to checkout with their cart still live. The handler
  // now returns alreadyPaid for exactly the orders this predicate accepts.
  const { isOrderAlreadyPaid } = require('../lib/payments/create_checkout');
  assert.strictEqual(
    isOrderAlreadyPaid({ paymentMethod: 'GCash', status: 'Pending', paymentStatus: 'PAID' }),
    true,
  );
  assert.strictEqual(
    isOrderAlreadyPaid({ paymentMethod: 'gcash', status: 'Preparing', paymentStatus: 'PAID' }),
    true,
    'method casing is normalised, and Preparing is still payable-visible',
  );
  assert.strictEqual(
    isOrderAlreadyPaid({ paymentMethod: 'Cash', status: 'Pending', paymentStatus: 'PAID' }),
    false,
    'Cash orders are never alreadyPaid via the GCash checkout path',
  );
  assert.strictEqual(
    isOrderAlreadyPaid({ paymentMethod: 'GCash', status: 'Pending', paymentStatus: 'AWAITING_PAYMENT' }),
    false,
  );
  assert.strictEqual(
    isOrderAlreadyPaid({ paymentMethod: 'GCash', status: 'Completed', paymentStatus: 'PAID' }),
    true,
    'PAID+Completed is still a paid order: show the receipt, never bounce to checkout (D2)',
  );
  assert.strictEqual(
    isOrderAlreadyPaid({ paymentMethod: 'GCash', status: 'Cancelled', paymentStatus: 'PAID' }),
    false,
  );
});

test('paymongoWebhook logs at error (not warn) for a verified-but-unparseable payload (audit F5)', async () => {
  // F5: after HMAC verification, an unparseable envelope used to log warn
  // and ack 200 — invisible to alerting. If PayMongo changes its envelope,
  // verified paid events would drop silently. The handler must log at
  // error (alertable) naming the top-level shape, while still acking 200
  // (a retry cannot fix a shape mismatch).
  const crypto = require('node:crypto');
  const { paymongoWebhook } = require('../lib/payments/webhook');
  const { paymongoWebhookSecret } = require('../lib/secrets');
  const { logger } = require('firebase-functions');
  const securityMod = require('../lib/util/security');
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  // A valid verdict consumes the fixed-window limiter before parsing; stub
  // it so the unit test never touches real Firestore.
  securityMod.enforceFixedWindowRateLimit = async () => {};
  const origSecret = paymongoWebhookSecret.value;
  const origError = logger.error;
  const origWarn = logger.warn;
  const errorLines = [];
  const warnLines = [];
  logger.error = (...args) => { errorLines.push(args.map(String).join(' ')); };
  logger.warn = (...args) => { warnLines.push(args.map(String).join(' ')); };
  const secret = 'whsec_test_secret';
  const rawBody = JSON.stringify({ data: { attributes: { note: 'envelope without type/id' } } });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  let statusCode = null;
  const req = {
    method: 'POST',
    headers: { 'paymongo-signature': `t=${t},te=${sig}` },
    rawBody: Buffer.from(rawBody),
    body: JSON.parse(rawBody),
    ip: '203.0.113.20',
  };
  const res = {
    status(code) { statusCode = code; return this; },
    send() { return this; },
  };
  try {
    paymongoWebhookSecret.value = () => secret;
    await paymongoWebhook(req, res);
    assert.strictEqual(statusCode, 200, 'a shape mismatch still acks 200 (retry cannot fix it)');
    assert.ok(
      errorLines.some((l) => /unparseable envelope/.test(l)),
      `expected an error-level unparseable-envelope log, got errors=${JSON.stringify(errorLines)} warns=${JSON.stringify(warnLines)}`,
    );
    assert.ok(!warnLines.some((l) => /Invalid webhook payload/.test(l)), 'must not fall back to the old warn-only line');
  } finally {
    paymongoWebhookSecret.value = origSecret;
    logger.error = origError;
    logger.warn = origWarn;
    securityMod.enforceFixedWindowRateLimit = origLimiter;
  }
});

test('paymongoWebhook rejects invalid signatures before touching Firestore rate limits', async () => {
  const { paymongoWebhook } = require('../lib/payments/webhook');
  const { paymongoWebhookSecret } = require('../lib/secrets');
  const origSecret = paymongoWebhookSecret.value;
  let statusCode = null;
  let body = null;
  const req = {
    method: 'POST',
    headers: { 'paymongo-signature': 't=1700000000,li=0000000000000000000000000000000000000000000000000000000000000000' },
    rawBody: Buffer.from('{}'),
    body: {},
    ip: '203.0.113.10',
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    send(msg) {
      body = msg;
      return this;
    },
  };
  try {
    paymongoWebhookSecret.value = () => 'whsec_test_secret';
    await paymongoWebhook(req, res);
    assert.strictEqual(statusCode, 401);
    assert.strictEqual(body, 'Invalid signature');
  } finally {
    paymongoWebhookSecret.value = origSecret;
  }
});

test('paymongoWebhook logs error when signature header present but rawBody missing (R5)', async () => {
  const { paymongoWebhook } = require('../lib/payments/webhook');
  const { paymongoWebhookSecret } = require('../lib/secrets');
  const { logger } = require('firebase-functions');
  const origSecret = paymongoWebhookSecret.value;
  const origError = logger.error;
  const origWarn = logger.warn;
  let errorLines = 0;
  let warnLines = 0;
  logger.error = () => { errorLines++; };
  logger.warn = () => { warnLines++; };
  let statusCode = null;
  const req = {
    method: 'POST',
    headers: { 'paymongo-signature': 't=1700000000,li=0000000000000000000000000000000000000000000000000000000000000000' },
    // No rawBody: the framework failed to populate the signed bytes.
    body: {},
    ip: '203.0.113.11',
  };
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    send() {
      return this;
    },
  };
  try {
    paymongoWebhookSecret.value = () => 'whsec_test_secret';
    await paymongoWebhook(req, res);
    assert.strictEqual(statusCode, 401);
    assert.strictEqual(errorLines, 1, 'missing rawBody with a signature header is an ops-visible error, not a silent warn');
    assert.strictEqual(warnLines, 0);
  } finally {
    paymongoWebhookSecret.value = origSecret;
    logger.error = origError;
    logger.warn = origWarn;
  }
});

test('paymongoWebhook throttles authentic-but-stale deliveries before the durable exception write (audit L2/D6)', async () => {
  const crypto = require('node:crypto');
  const { paymongoWebhook } = require('../lib/payments/webhook');
  const { paymongoWebhookSecret } = require('../lib/secrets');
  const securityMod = require('../lib/util/security');
  const firestoreMod = require('firebase-admin/firestore');
  const origSecret = paymongoWebhookSecret.value;
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  const origGetFirestore = firestoreMod.getFirestore;
  const secret = 'whsec_test_secret';
  // Authentic HMAC, stale timestamp (>300s old), paid event type — the exact
  // path that used to force a Firestore transaction per replayed delivery
  // before any throttling.
  const body = JSON.stringify({
    data: {
      attributes: {
        type: 'checkout_session.payment.paid',
        data: { id: 'cs_stale_replay_1' },
      },
    },
  });
  const t = String(Math.floor(Date.now() / 1000) - 3600);
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  const makeReq = () => ({
    method: 'POST',
    headers: { 'paymongo-signature': `t=${t},te=${sig}` },
    rawBody: Buffer.from(body),
    body: JSON.parse(body),
    ip: '203.0.113.99',
  });
  const makeRes = () => {
    const r = { statusCode: null, body: null };
    r.status = (code) => { r.statusCode = code; return r; };
    r.send = (msg) => { r.body = msg; return r; };
    return r;
  };
  let exceptionWrites = 0;
  const fakeDb = {
    collection() {
      return {
        doc() {
          return {
            async set() { exceptionWrites += 1; },
            async get() { return { exists: false, data: () => undefined }; },
          };
        },
        where() { throw new Error('unbounded scan not expected in this test'); },
      };
    },
    async runTransaction(fn) {
      return fn({
        get: async () => ({ exists: false, data: () => undefined }),
        set: () => { exceptionWrites += 1; },
      });
    },
  };
  try {
    paymongoWebhookSecret.value = () => secret;
    firestoreMod.getFirestore = () => fakeDb;
    // Exhausted limiter: 429 and NO durable write (the L2 ordering).
    securityMod.enforceFixedWindowRateLimit = async () => {
      const { HttpsError } = require('firebase-functions/v2/https');
      throw new HttpsError('resource-exhausted', 'rate limited');
    };
    const throttled = makeRes();
    await paymongoWebhook(makeReq(), throttled);
    assert.equal(throttled.statusCode, 429);
    assert.equal(exceptionWrites, 0, 'stale deliveries must be throttled before the durable write');
    // Under the limit: the pre-existing behavior survives — 401 with the
    // durable reconciliation row.
    securityMod.enforceFixedWindowRateLimit = async () => undefined;
    const recorded = makeRes();
    await paymongoWebhook(makeReq(), recorded);
    assert.equal(recorded.statusCode, 401);
    assert.ok(exceptionWrites >= 1, 'under the limit the stale paid event still records its exception row');
  } finally {
    paymongoWebhookSecret.value = origSecret;
    securityMod.enforceFixedWindowRateLimit = origLimiter;
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('paymongoWebhook answers 500 (not 401) when the stale-signature exception persist fails (F8)', async () => {
  const crypto = require('node:crypto');
  const { paymongoWebhook } = require('../lib/payments/webhook');
  const { paymongoWebhookSecret } = require('../lib/secrets');
  const securityMod = require('../lib/util/security');
  const firestoreMod = require('firebase-admin/firestore');
  const origSecret = paymongoWebhookSecret.value;
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  const origGetFirestore = firestoreMod.getFirestore;
  const secret = 'whsec_test_secret';
  // Same authentic-but-stale paid delivery as the throttling test above, but
  // the durable write throws: the handler must ask PayMongo to redeliver
  // (500) instead of acking 401 and dropping verified money to logs only.
  const body = JSON.stringify({
    data: {
      attributes: {
        type: 'checkout_session.payment.paid',
        data: { id: 'cs_stale_persist_fail' },
      },
    },
  });
  const t = String(Math.floor(Date.now() / 1000) - 3600);
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  const failingDb = {
    collection() {
      return {
        doc() {
          return {
            async get() { throw new Error('firestore down'); },
            async set() { throw new Error('firestore down'); },
          };
        },
      };
    },
    async runTransaction(fn) {
      return fn({
        get: async () => { throw new Error('firestore down'); },
        set: () => { throw new Error('firestore down'); },
      });
    },
  };
  const makeRes = () => {
    const r = { statusCode: null, body: null };
    r.status = (code) => { r.statusCode = code; return r; };
    r.send = (msg) => { r.body = msg; return r; };
    return r;
  };
  try {
    paymongoWebhookSecret.value = () => secret;
    firestoreMod.getFirestore = () => failingDb;
    securityMod.enforceFixedWindowRateLimit = async () => undefined;
    const res = makeRes();
    await paymongoWebhook({
      method: 'POST',
      headers: { 'paymongo-signature': `t=${t},te=${sig}` },
      rawBody: Buffer.from(body),
      body: JSON.parse(body),
      ip: '203.0.113.100',
    }, res);
    assert.equal(res.statusCode, 500, 'a failed stale-exception persist must request redelivery, not 401');
    assert.equal(res.body, 'Retry');
  } finally {
    paymongoWebhookSecret.value = origSecret;
    securityMod.enforceFixedWindowRateLimit = origLimiter;
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('paymongoWebhook records a payment exception and returns 200 when a paid session cannot attach', async () => {
  const { paymongoWebhook } = require('../lib/payments/webhook');
  const { paymongoWebhookSecret, paymongoSecret } = require('../lib/secrets');
  const firestoreMod = require('firebase-admin/firestore');
  const origSecret = paymongoWebhookSecret.value;
  const origPaymongoSecret = paymongoSecret.value;
  const origGetFirestore = firestoreMod.getFirestore;
  const origFetch = global.fetch;
  const writes = new Map();
  const fakeDb = {
    collection(name) {
      return {
        doc(id) {
          const key = `${name}/${id}`;
          return {
            id,
            path: key,
            async get() { return { exists: writes.has(key), data: () => writes.get(key) }; },
            async set(payload, opts) {
              const prev = opts?.merge ? (writes.get(key) || {}) : {};
              writes.set(key, { ...prev, ...payload });
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      return fn({
        get: async (ref) => ref.get(),
        set: (ref, payload) => { writes.set(ref.path, payload); },
        update: () => {},
      });
    },
  };
  firestoreMod.getFirestore = () => fakeDb;
  // Paid session with no order reference: checkPaidSession fails, so the
  // webhook must persist an OPEN exception and ack 200 (no PayMongo retry),
  // not 500.
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      data: {
        id: 'cs_orphan_e2e',
        attributes: {
          status: 'paid',
          reference_number: '',
          metadata: {},
          payments: [{ id: 'pay_orphan_1', attributes: { status: 'paid', amount: 9900, currency: 'PHP' } }],
          line_items: [{ amount: 9900, currency: 'PHP' }],
        },
      },
    }),
  });
  const secret = 'whsec_test_secret';
  const t = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({
    data: {
      attributes: {
        type: 'checkout_session.payment.paid',
        data: { id: 'cs_orphan_e2e' },
      },
    },
  });
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  let statusCode = null;
  let responseBody = null;
  const req = {
    method: 'POST',
    headers: { 'paymongo-signature': `t=${t},te=${sig}` },
    rawBody: Buffer.from(body),
    body: JSON.parse(body),
    ip: '203.0.113.11',
  };
  const res = {
    status(code) { statusCode = code; return this; },
    send(msg) { responseBody = msg; return this; },
  };
  try {
    paymongoWebhookSecret.value = () => secret;
    paymongoSecret.value = () => 'sk_test_123';
    await paymongoWebhook(req, res);
    assert.strictEqual(statusCode, 200);
    assert.strictEqual(responseBody, 'OK');
    const saved = writes.get('paymentExceptions/cs_orphan_e2e');
    assert.ok(saved, 'a payment exception doc is persisted for the unattachable session');
    assert.strictEqual(saved.status, 'OPEN');
    assert.strictEqual(saved.source, 'webhook');
  } finally {
    paymongoWebhookSecret.value = origSecret;
    paymongoSecret.value = origPaymongoSecret;
    firestoreMod.getFirestore = origGetFirestore;
    global.fetch = origFetch;
  }
});

test('paymongoWebhook answers 500 (not 200) when the payment-exception write fails, so PayMongo retries', async () => {
  const { paymongoWebhook } = require('../lib/payments/webhook');
  const { paymongoWebhookSecret, paymongoSecret } = require('../lib/secrets');
  const firestoreMod = require('firebase-admin/firestore');
  const origSecret = paymongoWebhookSecret.value;
  const origPaymongoSecret = paymongoSecret.value;
  const origGetFirestore = firestoreMod.getFirestore;
  const origFetch = global.fetch;
  // Transient Firestore failure: every write rejects. The webhook must ask
  // PayMongo to redeliver (500) instead of acking 200 and losing the
  // verified money with no reconciliation record (B1).
  const failingDb = {
    collection() {
      return {
        doc(id) {
          return {
            id,
            path: `paymentExceptions/${id}`,
            async get() { throw new Error('firestore unavailable'); },
            async set() { throw new Error('firestore unavailable'); },
          };
        },
      };
    },
    async runTransaction(fn) {
      return fn({
        get: async (ref) => ref.get(),
        set: () => { throw new Error('firestore unavailable'); },
        update: () => {},
      });
    },
  };
  firestoreMod.getFirestore = () => failingDb;
  // Orphan paid session (no order reference): the exception write is the
  // only persistence this event gets.
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      data: {
        id: 'cs_orphan_retry',
        attributes: {
          status: 'paid',
          reference_number: '',
          metadata: {},
          payments: [{ id: 'pay_orphan_retry', attributes: { status: 'paid', amount: 9900, currency: 'PHP' } }],
          line_items: [{ amount: 9900, currency: 'PHP' }],
        },
      },
    }),
  });
  const secret = 'whsec_test_secret';
  const t = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({
    data: {
      attributes: {
        type: 'checkout_session.payment.paid',
        data: { id: 'cs_orphan_retry' },
      },
    },
  });
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  let statusCode = null;
  let responseBody = null;
  const req = {
    method: 'POST',
    headers: { 'paymongo-signature': `t=${t},te=${sig}` },
    rawBody: Buffer.from(body),
    body: JSON.parse(body),
    ip: '203.0.113.12',
  };
  const res = {
    status(code) { statusCode = code; return this; },
    send(msg) { responseBody = msg; return this; },
  };
  try {
    paymongoWebhookSecret.value = () => secret;
    paymongoSecret.value = () => 'sk_test_123';
    await paymongoWebhook(req, res);
    assert.strictEqual(statusCode, 500, 'a failed exception write must not ack 200 — PayMongo would stop redelivering');
    assert.strictEqual(responseBody, 'Retry');
  } finally {
    paymongoWebhookSecret.value = origSecret;
    paymongoSecret.value = origPaymongoSecret;
    firestoreMod.getFirestore = origGetFirestore;
    global.fetch = origFetch;
  }
});

test('paymongoWebhook asks PayMongo to retry (500) when a verified paid event\'s session lookup returns 404', async () => {
  const { paymongoWebhook } = require('../lib/payments/webhook');
  const { paymongoWebhookSecret, paymongoSecret } = require('../lib/secrets');
  const origSecret = paymongoWebhookSecret.value;
  const origPaymongoSecret = paymongoSecret.value;
  const origFetch = global.fetch;
  // The signature is verified before this point, so a `payment.paid` event
  // whose session lookup 404s (PayMongo replication lag right after payment)
  // is verified money. Acking 200 drops it forever; 500 makes PayMongo
  // redeliver and settlement is idempotent per markOrderPaidOnce.
  global.fetch = async () => ({
    ok: false,
    status: 404,
    statusText: 'Not Found',
    json: async () => ({ errors: [{ code: 'resource_not_found', detail: 'No checkout session found.' }] }),
  });
  const secret = 'whsec_test_secret';
  const t = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({
    data: {
      attributes: {
        type: 'checkout_session.payment.paid',
        data: { id: 'cs_lagging' },
      },
    },
  });
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  let statusCode = null;
  let responseBody = null;
  const req = {
    method: 'POST',
    headers: { 'paymongo-signature': `t=${t},te=${sig}` },
    rawBody: Buffer.from(body),
    body: JSON.parse(body),
    ip: '203.0.113.13',
  };
  const res = {
    status(code) { statusCode = code; return this; },
    send(msg) { responseBody = msg; return this; },
  };
  try {
    paymongoWebhookSecret.value = () => secret;
    paymongoSecret.value = () => 'sk_test_123';
    await paymongoWebhook(req, res);
    assert.strictEqual(statusCode, 500, 'a not-found lookup on a verified paid event must not ack 200');
    assert.strictEqual(responseBody, 'Retry');
  } finally {
    paymongoWebhookSecret.value = origSecret;
    paymongoSecret.value = origPaymongoSecret;
    global.fetch = origFetch;
  }
});

test('paymongoWebhook asks PayMongo to retry (500) when a payment.failed event\'s session lookup returns 404', async () => {
  const { paymongoWebhook } = require('../lib/payments/webhook');
  const { paymongoWebhookSecret, paymongoSecret } = require('../lib/secrets');
  const origSecret = paymongoWebhookSecret.value;
  const origPaymongoSecret = paymongoSecret.value;
  const origFetch = global.fetch;
  // Symmetric to the payment.paid twin: a verified payment.failed event
  // whose session lookup 404s (replication lag) must not ack 200 and leave
  // the order AWAITING_PAYMENT until the 24h expiry sweep.
  global.fetch = async () => ({
    ok: false,
    status: 404,
    statusText: 'Not Found',
    json: async () => ({ errors: [{ code: 'resource_not_found', detail: 'No checkout session found.' }] }),
  });
  const secret = 'whsec_test_secret';
  const t = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({
    data: {
      attributes: {
        type: 'checkout_session.payment.failed',
        data: { id: 'cs_lagging_failed' },
      },
    },
  });
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  let statusCode = null;
  let responseBody = null;
  const req = {
    method: 'POST',
    headers: { 'paymongo-signature': `t=${t},te=${sig}` },
    rawBody: Buffer.from(body),
    body: JSON.parse(body),
    ip: '203.0.113.14',
  };
  const res = {
    status(code) { statusCode = code; return this; },
    send(msg) { responseBody = msg; return this; },
  };
  try {
    paymongoWebhookSecret.value = () => secret;
    paymongoSecret.value = () => 'sk_test_123';
    await paymongoWebhook(req, res);
    assert.strictEqual(statusCode, 500, 'a not-found lookup on a verified payment.failed event must not ack 200');
    assert.strictEqual(responseBody, 'Retry');
  } finally {
    paymongoWebhookSecret.value = origSecret;
    paymongoSecret.value = origPaymongoSecret;
    global.fetch = origFetch;
  }
});

test('countOpenPaymentExceptions counts OPEN via the indexed aggregate, with a bounded fallback scan', async () => {
  // Indexed path: count() aggregate reports the backlog directly; the
  // missing-status scan finds nothing (D4 population parity).
  const indexedDb = {
    collection() {
      return {
        where() {
          return {
            count() {
              return {
                async get() {
                  return { data: () => ({ count: 3 }) };
                },
              };
            },
          };
        },
        orderBy() {
          return {
            limit: () => ({ async get() { return { docs: [] }; } }),
            startAfter: () => ({ limit: () => ({ async get() { return { docs: [] }; } }) }),
          };
        },
      };
    },
  };
  assert.deepStrictEqual(await countOpenPaymentExceptions(indexedDb), { count: 3, capped: false });

  // Indexed path includes missing-status rows (writer read-failure path)
  // that the `status == 'OPEN'` aggregate misses (D4).
  const withMissingDb = {
    collection() {
      const allDocs = [
        { id: 'a', data: () => ({ status: 'OPEN' }) },
        { id: 'b', data: () => ({}) },
        { id: 'c', data: () => ({ status: 'RESOLVED' }) },
        { id: 'd', data: () => ({ status: '' }) },
      ];
      return {
        where() {
          return {
            count() {
              return {
                async get() {
                  return { data: () => ({ count: 1 }) };
                },
              };
            },
          };
        },
        orderBy() {
          return {
            limit: (n) => ({ async get() { return { docs: allDocs.slice(0, n) }; } }),
            startAfter: () => ({ limit: () => ({ async get() { return { docs: [] }; } }) }),
          };
        },
      };
    },
  };
  // 1 explicit OPEN (aggregate) + 2 missing-status (b, d) = 3.
  assert.deepStrictEqual(await countOpenPaymentExceptions(withMissingDb), { count: 3, capped: false });

  // Fallback path: the composite index is missing, so page newest-first;
  // RESOLVED rows are skipped, legacy rows without a status count as OPEN.
  const docs = [
    { id: 'a', data: () => ({ status: 'OPEN' }) },
    { id: 'b', data: () => ({ status: 'RESOLVED' }) },
    { id: 'c', data: () => ({}) },
    { id: 'd', data: () => ({ status: 'OPEN' }) },
  ];
  const fallbackDb = {
    collection() {
      const missingIndex = () => {
        const err = new Error('The query requires an index');
        err.code = 9;
        throw err;
      };
      return {
        where() {
          return { count: () => ({ get: async () => missingIndex() }) };
        },
        orderBy() {
          return {
            limit: (n) => ({
              async get() {
                return { docs: docs.slice(0, n) };
              },
            }),
            startAfter: () => ({
              limit: (n) => ({
                async get() {
                  return { docs: [] };
                },
              }),
            }),
          };
        },
      };
    },
  };
  assert.deepStrictEqual(await countOpenPaymentExceptions(fallbackDb), { count: 3, capped: false });

  // Unexpected failures propagate so the caller can degrade (daily report
  // omits the line) instead of silently reporting a false zero.
  const brokenDb = {
    collection() {
      return {
        where() {
          return {
            count() {
              return {
                async get() {
                  const err = new Error('boom');
                  err.code = 'unavailable';
                  throw err;
                },
              };
            },
          };
        },
      };
    },
  };
  await assert.rejects(() => countOpenPaymentExceptions(brokenDb), /boom/);
});

test('countOpenPaymentExceptions memoizes the pre-index fallback scan (P-3)', async () => {
  let scans = 0;
  const docs = [
    { id: 'a', data: () => ({ status: 'OPEN' }) },
    { id: 'b', data: () => ({ status: 'RESOLVED' }) },
    { id: 'c', data: () => ({}) },
  ];
  const fallbackDb = {
    collection() {
      const missingIndex = () => {
        const err = new Error('The query requires an index');
        err.code = 9;
        throw err;
      };
      return {
        where() {
          return { count: () => ({ get: async () => missingIndex() }) };
        },
        orderBy() {
          return {
            limit: (n) => ({
              async get() {
                scans += 1;
                return { docs: docs.slice(0, n) };
              },
            }),
            startAfter: () => ({
              limit: (n) => ({
                async get() {
                  scans += 1;
                  return { docs: [] };
                },
              }),
            }),
          };
        },
      };
    },
  };
  // 1 explicit OPEN + 1 missing-status = 2; a short page ends the scan.
  assert.deepStrictEqual(await countOpenPaymentExceptions(fallbackDb), { count: 2, capped: false });
  const scansAfterFirst = scans;
  assert.ok(scansAfterFirst > 0, 'first call scans');
  assert.deepStrictEqual(await countOpenPaymentExceptions(fallbackDb), { count: 2, capped: false });
  assert.equal(scans, scansAfterFirst, 'second call within the TTL reuses the memoized fallback scan');
  invalidateMissingStatusCount(fallbackDb);
  assert.deepStrictEqual(await countOpenPaymentExceptions(fallbackDb), { count: 2, capped: false });
  assert.ok(scans > scansAfterFirst, 'invalidation forces a rescan');
});

test('countOpenPaymentExceptions reports capped even when the scanned window holds zero OPEN (starved window, D3)', async () => {
  // 2,500 docs newest-first: the first 2,000 (the scan cap) are all RESOLVED,
  // older OPEN rows sit past the window. The fallback must report
  // `capped: true` with count 0 so callers surface "check incomplete"
  // instead of reading a clean queue.
  const PAGE = 200;
  const TOTAL = 2500;
  const CAP = 2000;
  const docAt = (i) => ({ id: `d${i}`, data: () => ({ status: i < CAP ? 'RESOLVED' : 'OPEN' }) });
  const cappedDb = {
    collection() {
      return {
        where() {
          return {
            count: () => ({
              get: async () => {
                const err = new Error('The query requires an index');
                err.code = 9;
                throw err;
              },
            }),
          };
        },
        orderBy() {
          return {
            limit: (n) => ({
              async get() {
                return { docs: Array.from({ length: Math.min(n, TOTAL) }, (_, k) => docAt(k)) };
              },
            }),
            startAfter: (cursor) => ({
              limit: (n) => ({
                async get() {
                  const start = Number(String(cursor.id).slice(1)) + 1;
                  const docs = [];
                  for (let k = start; k < Math.min(start + n, TOTAL); k++) docs.push(docAt(k));
                  return { docs };
                },
              }),
            }),
          };
        },
      };
    },
  };
  const result = await countOpenPaymentExceptions(cappedDb);
  assert.strictEqual(result.capped, true);
  assert.strictEqual(result.count, 0, 'zero OPEN inside the newest window must still report capped, never a clean queue');
  // Sanity: PAGE is only the fake's page size; the real cap is 2,000.
  assert.strictEqual(PAGE, 200);
});

test('salesReportMessage surfaces the OPEN payment-exception backlog only when above zero', () => {
  const base = {
    date: '2026-12-10',
    totalSales: 1000,
    kioskSales: 600,
    staffSales: 400,
    totalOrders: 5,
    topItems: [{ name: 'Wrap', qty: 2 }],
  };
  const withBacklog = salesReportMessage({ ...base, openPaymentExceptions: 2 }, { title: 'Daily Sales Report', footer: 'ok' });
  assert.match(withBacklog, /2 payment exception\(s\) OPEN/);
  const clean = salesReportMessage({ ...base, openPaymentExceptions: 0 }, { title: 'Daily Sales Report', footer: 'ok' });
  assert.doesNotMatch(clean, /payment exception/);
  const unread = salesReportMessage(base, { title: 'Daily Sales Report', footer: 'ok' });
  assert.doesNotMatch(unread, /payment exception/);
  // Capped pre-index scans surface even at count 0 (D3): zero OPEN inside the
  // newest window must never read as a clean queue.
  const cappedZero = salesReportMessage(
    { ...base, openPaymentExceptions: 0, openPaymentExceptionsCapped: true },
    { title: 'Daily Sales Report', footer: 'ok' },
  );
  assert.match(cappedZero, /backlog check incomplete/);
  const cappedWithCount = salesReportMessage(
    { ...base, openPaymentExceptions: 2, openPaymentExceptionsCapped: true },
    { title: 'Daily Sales Report', footer: 'ok' },
  );
  assert.match(cappedWithCount, /2 payment exception\(s\) OPEN/);
  // A capped count is a floor (D8): the line must say "at least", never
  // present a window count as the exact backlog.
  assert.match(cappedWithCount, /at least 2 payment exception\(s\) OPEN/);
});

test('countOpenPaymentExceptions stays uncapped when the scan lands exactly on the cap (probe-empty, D8/D10)', async () => {
  const CAP = 2000;
  const docAt = (i) => ({ id: `d${i}`, data: () => ({ status: 'RESOLVED' }) });
  const page = (docs, afterId) => {
    const start = afterId == null ? 0 : Number(String(afterId).slice(1)) + 1;
    return { docs: docs.slice(start, start + docs.length) };
  };
  const allDocs = Array.from({ length: CAP }, (_, i) => docAt(i));

  // Fallback path: exactly CAP docs, all RESOLVED → the probe finds nothing
  // past the cap, so `capped` stays false and count is an exact 0.
  const exactFallbackDb = {
    collection() {
      return {
        where() {
          return {
            count: () => ({
              get: async () => {
                const err = new Error('The query requires an index');
                err.code = 9;
                throw err;
              },
            }),
          };
        },
        orderBy() {
          return {
            limit: (n) => ({
              async get() {
                return { docs: allDocs.slice(0, n) };
              },
            }),
            startAfter: (cursor) => ({
              limit: (n) => ({
                async get() {
                  const start = Number(String(cursor.id).slice(1)) + 1;
                  return { docs: allDocs.slice(start, start + n) };
                },
              }),
            }),
          };
        },
      };
    },
  };
  assert.deepStrictEqual(
    await countOpenPaymentExceptions(exactFallbackDb),
    { count: 0, capped: false },
    'an exact-cap scan of the whole collection must not read as incomplete',
  );

  // Indexed path: aggregate 0 + missing-status scan exactly at cap with the
  // probe empty → uncapped, exact 0.
  const exactIndexedDb = {
    collection() {
      return {
        where() {
          return {
            count() {
              return {
                async get() {
                  return { data: () => ({ count: 0 }) };
                },
              };
            },
          };
        },
        orderBy() {
          return {
            limit: (n) => ({
              async get() {
                return { docs: allDocs.slice(0, n) };
              },
            }),
            startAfter: (cursor) => ({
              limit: (n) => ({
                async get() {
                  const start = Number(String(cursor.id).slice(1)) + 1;
                  return { docs: allDocs.slice(start, start + n) };
                },
              }),
            }),
          };
        },
      };
    },
  };
  assert.deepStrictEqual(
    await countOpenPaymentExceptions(exactIndexedDb),
    { count: 0, capped: false },
    'indexed exact-cap missing-status scan with an empty probe stays uncapped',
  );
});

test('countOpenPaymentExceptions memoizes the missing-status scan within the TTL; invalidation forces a rescan', async () => {
  let scans = 0;
  const allDocs = [
    { id: 'a', data: () => ({ status: 'OPEN' }) },
    { id: 'b', data: () => ({}) },
    { id: 'c', data: () => ({ status: 'RESOLVED' }) },
    { id: 'd', data: () => ({ status: '' }) },
  ];
  const db = {
    collection() {
      return {
        where() {
          return {
            count() {
              return {
                async get() {
                  return { data: () => ({ count: 1 }) };
                },
              };
            },
          };
        },
        orderBy() {
          return {
            limit: (n) => ({
              async get() {
                scans += 1;
                return { docs: allDocs.slice(0, n) };
              },
            }),
            startAfter: () => ({ limit: () => ({ async get() { return { docs: [] }; } }) }),
          };
        },
      };
    },
  };
  // 1 explicit OPEN (aggregate) + 2 missing-status (b, d) = 3.
  assert.deepStrictEqual(await countOpenPaymentExceptions(db), { count: 3, capped: false });
  const scansAfterFirst = scans;
  assert.ok(scansAfterFirst > 0, 'first call scans');
  assert.deepStrictEqual(await countOpenPaymentExceptions(db), { count: 3, capped: false });
  assert.equal(scans, scansAfterFirst, 'second call within the TTL reuses the memoized scan');
  invalidateMissingStatusCount(db);
  assert.deepStrictEqual(await countOpenPaymentExceptions(db), { count: 3, capped: false });
  assert.ok(scans > scansAfterFirst, 'invalidation forces a rescan');
});

test('recordPaymentException and resolveException invalidate the memoized missing-status count (paymongo wiring)', async () => {
  const store = new Map();
  const docRef = (id) => ({
    id,
    async get() {
      const data = store.get(id);
      return { exists: data !== undefined, data: () => data };
    },
    async set(patch) {
      store.set(id, { ...(store.get(id) ?? {}), ...patch });
    },
  });
  let scans = 0;
  const allDocs = [
    { id: 'a', data: () => ({ status: 'OPEN' }) },
    { id: 'b', data: () => ({}) },
  ];
  const db = {
    collection() {
      return {
        where() {
          return {
            count() {
              return {
                async get() {
                  return { data: () => ({ count: 1 }) };
                },
              };
            },
          };
        },
        orderBy() {
          return {
            limit: (n) => ({
              async get() {
                scans += 1;
                return { docs: allDocs.slice(0, n) };
              },
            }),
            startAfter: () => ({ limit: () => ({ async get() { return { docs: [] }; } }) }),
          };
        },
        doc: (id) => docRef(id),
      };
    },
    async runTransaction(fn) {
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, patch) => ref.set(patch),
        update: (ref, patch) => ref.set(patch),
      };
      return fn(tx);
    },
  };
  // 1 explicit OPEN (aggregate) + 1 missing-status (b) = 2, memoized.
  assert.deepStrictEqual(await countOpenPaymentExceptions(db), { count: 2, capped: false });
  const scansAfterFirst = scans;
  assert.ok(scansAfterFirst > 0, 'first call scans');
  assert.deepStrictEqual(await countOpenPaymentExceptions(db), { count: 2, capped: false });
  assert.equal(scans, scansAfterFirst, 'memoized within the TTL');
  // Writing a new exception through paymongo must drop the memoized scan.
  await recordPaymentException(db, { sessionId: 'cs_new', reason: 'amount_mismatch', source: 'webhook' });
  assert.deepStrictEqual(await countOpenPaymentExceptions(db), { count: 2, capped: false });
  assert.ok(scans > scansAfterFirst, 'recordPaymentException invalidated the memo');
  const scansAfterRecord = scans;
  // Resolving through paymongo must drop it again.
  store.set('cs_open', { status: 'OPEN' });
  const outcome = await resolveException(db, 'cs_open', 'staff_anna');
  assert.equal(outcome.status, 'resolved');
  assert.deepStrictEqual(await countOpenPaymentExceptions(db), { count: 2, capped: false });
  assert.ok(scans > scansAfterRecord, 'resolveException invalidated the memo');
});

test('paidPaymentAmountCentavos requires PHP currency and rejects empty/missing/non-PHP currencies', () => {
  assert.strictEqual(
    paidPaymentAmountCentavos([{ id: 'p1', attributes: { status: 'paid', amount: 15000, currency: 'PHP' } }]),
    15000,
  );
  assert.strictEqual(
    paidPaymentAmountCentavos([{ id: 'p2', attributes: { status: 'paid', amount: 15000, currency: ' php ' } }]),
    15000,
  );
  // L3: an absent/blank currency is a malformed payload, not a PHP payment.
  assert.strictEqual(
    paidPaymentAmountCentavos([{ id: 'p3', attributes: { status: 'paid', amount: 15000 } }]),
    null,
  );
  assert.strictEqual(
    paidPaymentAmountCentavos([{ id: 'p3b', attributes: { status: 'paid', amount: 15000, currency: '' } }]),
    null,
  );
  assert.strictEqual(
    paidPaymentAmountCentavos([{ id: 'p3c', attributes: { status: 'paid', amount: 15000, currency: '   ' } }]),
    null,
  );
  assert.strictEqual(
    paidPaymentAmountCentavos([{ id: 'p4', attributes: { status: 'paid', amount: 15000, currency: 'USD' } }]),
    null,
  );
  assert.strictEqual(
    hasPaidPaymentForAmount([{ id: 'p5', attributes: { status: 'paid', amount: 15000, currency: 'USD' } }], 150),
    false,
  );
  assert.strictEqual(
    hasPaidPaymentForAmount([{ id: 'p6', attributes: { status: 'paid', amount: 15000 } }], 150),
    false,
  );
});

test('paidPaymentRejectionDetail distinguishes currency rejection (amount kept) from amount-less payments', () => {
  const { paidPaymentRejectionDetail } = require('../lib/payments/paymongo');
  assert.deepStrictEqual(
    paidPaymentRejectionDetail([{ id: 'p1', attributes: { status: 'paid', amount: 15000 } }]),
    { kind: 'currency', currency: '(missing)', amountCentavos: 15000 },
  );
  assert.deepStrictEqual(
    paidPaymentRejectionDetail([{ id: 'p2', attributes: { status: 'paid', amount: 15000, currency: 'USD' } }]),
    { kind: 'currency', currency: 'USD', amountCentavos: 15000 },
  );
  assert.deepStrictEqual(
    paidPaymentRejectionDetail([{ id: 'p3', attributes: { status: 'paid', currency: 'PHP' } }]),
    { kind: 'no-amount' },
  );
  assert.deepStrictEqual(
    paidPaymentRejectionDetail([{ id: 'p4', attributes: { status: 'paid', amount: 15000, currency: 'PHP' } }]),
    { kind: 'no-amount' },
  );
});

test('projectOrder and projectOrderSummary clamp non-finite/negative numbers and invalid coordinates', () => {
  const { projectOrder, projectOrderSummary } = require('../lib/orders/kds');
  const raw = {
    orderId: 'LU-261124-0001',
    lat: 95,
    lng: Number.POSITIVE_INFINITY,
    deliveryFee: -25,
    totalAmount: Number.POSITIVE_INFINITY,
    paymentMethod: 'Cash',
    status: 'Pending',
    items: [null, { name: 'Wrap', quantity: -2, qty: 3, price: -10 }, { name: 'Tea', quantity: Number.NaN, price: Number.POSITIVE_INFINITY }],
  };
  const full = projectOrder('doc_bad', raw);
  assert.strictEqual(full.lat, null);
  assert.strictEqual(full.lng, null);
  assert.strictEqual(full.deliveryFee, 0);
  assert.strictEqual(full.total, 0);
  assert.strictEqual(full.itemsCount, 3);
  assert.strictEqual(full.items[0].name, '');
  assert.strictEqual(full.items[1].qty, 3);
  assert.strictEqual(full.items[1].price, 0);
  assert.strictEqual(full.items[2].price, 0);

  const summary = projectOrderSummary('doc_bad', raw);
  assert.strictEqual(summary.total, 0);
  assert.strictEqual(summary.itemsCount, 3);
});

test('markOrderPaidOnce atomically mirrors a paid GCash order to kds_orders in the same transaction', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  const txSets = [];
  try {
    firestoreMod.getFirestore = () => ({
      collection(name) {
        return {
          doc(id) {
            return { path: `${name}/${id}`, id };
          },
        };
      },
      async runTransaction(fn) {
        return fn({
          async get() {
            return {
              exists: true,
              data: () => ({
                orderId: 'LU-GCASH-PAID',
                customerName: 'Ben',
                paymentMethod: 'GCash',
                paymentStatus: 'AWAITING_PAYMENT',
                checkoutSessionId: 'cs_live',
                totalAmount: 150,
                status: 'Pending',
                type: 'Delivery',
                items: [{ name: 'Shawarma Wrap', variant: 'Solo', quantity: 2, price: 75 }],
                timestamp: '2026-11-24T12:00:00.000Z',
              }),
            };
          },
          set(ref, doc, opts) {
            txSets.push({ ref, doc, opts });
          },
        });
      },
    });

    const result = await markOrderPaidOnce({ id: 'ord_gcash_1' }, 'pay_live_1', '', 'cs_live', 15000);
    assert.deepStrictEqual(result, { transitioned: true, alreadyPaid: false });
    assert.strictEqual(txSets.length, 2);
    assert.strictEqual(txSets[1].ref.path, 'kds_orders/ord_gcash_1');
    assert.strictEqual(txSets[1].doc.paymentStatus, 'PAID');
    assert.strictEqual(txSets[1].doc.orderNumber, 'LU-GCASH-PAID');
    assert.strictEqual(txSets[1].doc.paymongoPaymentId, undefined, 'mirror never leaks payment ids');
    assert.strictEqual(typeof txSets[1].doc.sourceEventMs, 'number');
    assert.ok(txSets[1].doc.expireAt);
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('isCheckoutSessionReusable rejects expired, not_found, failed, and paid sessions', () => {
  const { isCheckoutSessionReusable } = require('../lib/payments/paymongo');
  assert.strictEqual(isCheckoutSessionReusable({ status: 'not_found' }), false);
  assert.strictEqual(isCheckoutSessionReusable({ status: 'transient_error' }), true);
  assert.strictEqual(isCheckoutSessionReusable({ status: 'ok', session: { attributes: { status: 'active' }, payments: [] } }), true);
  assert.strictEqual(isCheckoutSessionReusable({ status: 'ok', session: { attributes: { status: 'expired' }, payments: [] } }), false);
  assert.strictEqual(isCheckoutSessionReusable({ status: 'ok', session: { attributes: { status: 'active' }, payments: [{ attributes: { status: 'failed' } }] } }), false);
  assert.strictEqual(isCheckoutSessionReusable({ status: 'ok', session: { attributes: { status: 'active' }, payments: [{ attributes: { status: 'paid' } }] } }), false);
});

test('claimCheckoutCreationLease serializes concurrent creation and allows replacing superseded sessions', async () => {
  const { claimCheckoutCreationLease, persistCheckoutSession } = require('../lib/payments/create_checkout');
  const nowMs = 1_750_000_000_000;
  const docState = {
    paymentMethod: 'GCash',
    paymentStatus: 'AWAITING_PAYMENT',
    status: 'Pending',
    checkoutSessionId: 'cs_dead',
    checkoutUrl: 'https://checkout.paymongo.com/cs_dead',
    checkoutCreatedAt: nowMs - 60_000,
  };
  const fakeDb = {
    async runTransaction(fn) {
      return fn({
        async get() { return { exists: true, data: () => ({ ...docState }) }; },
        set(_ref, data) { Object.assign(docState, data); },
      });
    },
  };

  const reused = await claimCheckoutCreationLease(fakeDb, { id: 'ord1' }, nowMs);
  assert.strictEqual(reused.action, 'reuse');

  const claimed = await claimCheckoutCreationLease(fakeDb, { id: 'ord1' }, nowMs, 'cs_dead');
  assert.strictEqual(claimed.action, 'create');
  assert.strictEqual(docState.checkoutCreatingAt, nowMs);

  const concurrent = await claimCheckoutCreationLease(fakeDb, { id: 'ord1' }, nowMs + 1000, 'cs_dead');
  assert.strictEqual(concurrent.action, 'in_flight');

  const persisted = await persistCheckoutSession(
    fakeDb,
    { id: 'ord1' },
    { sessionId: 'cs_fresh', checkoutUrl: 'https://checkout.paymongo.com/cs_fresh' },
    120,
    nowMs + 2000,
    'cs_dead',
  );
  assert.strictEqual(persisted.sessionId, 'cs_fresh');
  assert.strictEqual(docState.checkoutCreatingAt, null);
});

test('releaseCheckoutCreationLease only clears the lease its own caller claimed', async () => {
  const { claimCheckoutCreationLease, releaseCheckoutCreationLease } = require('../lib/payments/create_checkout');
  const nowMs = 1_750_000_000_000;
  const docState = {
    paymentMethod: 'GCash',
    paymentStatus: 'AWAITING_PAYMENT',
    status: 'Pending',
    checkoutSessionId: 'cs_dead',
    checkoutUrl: 'https://checkout.paymongo.com/cs_dead',
    checkoutCreatedAt: nowMs - 60_000,
  };
  const fakeDb = {
    async runTransaction(fn) {
      return fn({
        async get() { return { exists: true, data: () => ({ ...docState }) }; },
        set(_ref, data) { Object.assign(docState, data); },
      });
    },
  };

  const first = await claimCheckoutCreationLease(fakeDb, { id: 'ord1' }, nowMs, 'cs_dead');
  assert.strictEqual(first.action, 'create');

  // First caller's lease expires mid-flight; a second caller re-claims it.
  // The lease is 60s (must outlive the 10s POST + persist retries): a claim
  // at +16s is still in_flight, only past 60s may a second caller re-claim.
  const stillFlying = await claimCheckoutCreationLease(fakeDb, { id: 'ord1' }, nowMs + 16_000, 'cs_dead');
  assert.strictEqual(stillFlying.action, 'in_flight');
  const secondClaimMs = nowMs + 61_000;
  const second = await claimCheckoutCreationLease(fakeDb, { id: 'ord1' }, secondClaimMs, 'cs_dead');
  assert.strictEqual(second.action, 'create');
  assert.strictEqual(docState.checkoutCreatingAt, secondClaimMs);

  // The first caller's failure path must not clear the second caller's lease.
  assert.strictEqual(await releaseCheckoutCreationLease(fakeDb, { id: 'ord1' }, nowMs), false);
  assert.strictEqual(docState.checkoutCreatingAt, secondClaimMs);

  assert.strictEqual(await releaseCheckoutCreationLease(fakeDb, { id: 'ord1' }, secondClaimMs), true);
  assert.strictEqual(docState.checkoutCreatingAt, null);
});

test('persistCheckoutSession already-paid branch clears the creation lease', async () => {
  const { claimCheckoutCreationLease, persistCheckoutSession } = require('../lib/payments/create_checkout');
  const nowMs = 1_750_000_000_000;
  const docState = {
    paymentMethod: 'GCash',
    paymentStatus: 'AWAITING_PAYMENT',
    status: 'Pending',
    checkoutSessionId: 'cs_dead',
    checkoutUrl: 'https://checkout.paymongo.com/cs_dead',
    checkoutCreatedAt: nowMs - 60_000,
  };
  const fakeDb = {
    async runTransaction(fn) {
      return fn({
        async get() { return { exists: true, data: () => ({ ...docState }) }; },
        set(_ref, data) { Object.assign(docState, data); },
      });
    },
  };

  const claimed = await claimCheckoutCreationLease(fakeDb, { id: 'ord1' }, nowMs, 'cs_dead');
  assert.strictEqual(claimed.action, 'create');
  assert.strictEqual(docState.checkoutCreatingAt, nowMs);

  // The webhook settles the order between the PayMongo POST and persist.
  docState.paymentStatus = 'PAID';
  const persisted = await persistCheckoutSession(
    fakeDb,
    { id: 'ord1' },
    { sessionId: 'cs_fresh', checkoutUrl: 'https://checkout.paymongo.com/cs_fresh' },
    120,
    nowMs + 2000,
    'cs_dead',
  );
  assert.strictEqual(persisted.alreadyPaid, true);
  // The caller returns success on this path, so the catch-only lease release
  // never runs: persist itself must clear the lease or a fast retry hits
  // a spurious in_flight.
  assert.strictEqual(docState.checkoutCreatingAt, null);
});

test('verifyCheckoutPayment reports a PAID order without re-checking a rotated session', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const { verifyCheckoutPayment } = require('../lib/payments/verify_payment');
  const origGetFirestore = firestoreMod.getFirestore;
  // The paid session rotated out of the bounded list (not primary/initial):
  // the webhook settled it, so the held order must still report PAID instead
  // of throwing permission-denied off the pre-fetch list gate.
  const orderData = {
    orderId: 'LU-TEST-1',
    paymentStatus: 'PAID',
    checkoutSessionId: 'cs_new',
    initialCheckoutSessionId: 'cs_first',
    checkoutSessionIds: ['cs_a', 'cs_b'],
    verifiedTotal: 100,
    totalAmount: 100,
  };
  const fakeDb = {
    collection(name) {
      assert.strictEqual(name, 'orders');
      return {
        doc: () => ({
          async get() {
            return { exists: true, data: () => ({ ...orderData }) };
          },
        }),
      };
    },
  };
  firestoreMod.getFirestore = () => fakeDb;
  // Audit M1/L1: staff claims fail closed on inconclusive revocation
  // checks, so the staff seam carries a live bearer (Auth mocked to
  // resolve); the PAID short-circuit still requires the access proof —
  // a staff session satisfies it.
  const authMod = require('firebase-admin/auth');
  const origGetAuth = authMod.getAuth;
  authMod.getAuth = () => ({ verifyIdToken: async () => ({ uid: 'staff_anna' }) });
  const staffAuth = { uid: 'staff_anna', token: { role: 'staff' } };
  try {
    const ok = await verifyCheckoutPayment.run({
      data: { orderDocId: 'ordpaid1', checkoutSessionId: 'cs_rotated' },
      auth: staffAuth,
      rawRequest: { headers: { authorization: 'Bearer live-token' } },
    });
    assert.deepStrictEqual(ok, { paid: true, paymentStatus: 'PAID' });
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
    authMod.getAuth = origGetAuth;
  }
});

test('reconcilePaidCheckoutSession marks matching paid sessions PAID and rejects amount mismatches', async () => {
  const { reconcilePaidCheckoutSession } = require('../lib/payments/create_checkout');
  const calls = [];
  const markPaid = async (...args) => {
    calls.push(args);
    return { transitioned: true, alreadyPaid: false };
  };
  const orderRef = { id: 'ord_paid_1' };
  const orderData = { orderId: 'LU-PAID-1', totalAmount: 99 };

  const ok = await reconcilePaidCheckoutSession(
    orderRef,
    orderData,
    'cs_paid_1',
    [{ id: 'pay_1', attributes: { status: 'paid', amount: 9900, currency: 'PHP' } }],
    markPaid,
  );
  assert.strictEqual(ok.reconciled, true);
  assert.strictEqual(ok.paymentReview, false);
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0].slice(0, 5), [orderRef, 'pay_1', 'LU-PAID-1', 'cs_paid_1', 9900]);

  const mismatch = await reconcilePaidCheckoutSession(
    orderRef,
    orderData,
    'cs_paid_1',
    [{ id: 'pay_2', attributes: { status: 'paid', amount: 5000, currency: 'PHP' } }],
    markPaid,
  );
  assert.strictEqual(mismatch.reconciled, false);
  assert.strictEqual(mismatch.paymentReview, true, 'paid-but-unattached must surface as paymentReview, not a bare false');
  assert.strictEqual(calls.length, 1);
});

test('settleVerifiedPaidSession returns typed outcomes and records exceptions on mismatch or refusal', async () => {
  const exceptions = [];
  const recordException = async (_db, entry) => { exceptions.push(entry); };
  const orderRef = { id: 'ord_settle_1' };
  const payments = [{ id: 'pay_1', attributes: { status: 'paid', amount: 15000, currency: 'PHP' } }];

  const applied = await settleVerifiedPaidSession(
    { orderRef, orderDocId: 'ord_settle_1', sessionId: 'cs_1', payments, referenceNumber: 'LU-1', source: 'webhook' },
    { db: {}, markPaid: async () => ({ transitioned: true, alreadyPaid: false }), recordException },
  );
  assert.strictEqual(applied.status, 'applied');
  assert.strictEqual(exceptions.length, 0);

  const mismatch = await settleVerifiedPaidSession(
    {
      orderRef, orderDocId: 'ord_settle_1', sessionId: 'cs_1', payments,
      referenceNumber: 'LU-1', source: 'verify_callable', expectedTotalPhp: 200,
    },
    { db: {}, markPaid: async () => { throw new Error('must not run'); }, recordException },
  );
  assert.strictEqual(mismatch.status, 'amount_mismatch');
  assert.strictEqual(exceptions.length, 1);
  assert.strictEqual(exceptions[0].expectedCentavos, 20000);

  const refused = await settleVerifiedPaidSession(
    { orderRef, orderDocId: 'ord_settle_1', sessionId: 'cs_1', payments, referenceNumber: 'LU-1', source: 'webhook' },
    {
      db: {},
      markPaid: async (_ref, _pid, _refNo, _sid, _amt, opts) => {
        opts?.onRefusal?.({ reason: 'session_mismatch' });
        return { transitioned: false, alreadyPaid: false };
      },
      recordException,
    },
  );
  assert.strictEqual(refused.status, 'refused');
  assert.strictEqual(refused.reason, 'session_mismatch');
  assert.strictEqual(exceptions.length, 2);
  // Successful exception writes do not flag a persist failure (B1).
  assert.strictEqual(mismatch.exceptionPersistFailed, false);
  assert.strictEqual(refused.exceptionPersistFailed, false);
});

test('settleVerifiedPaidSession flags exceptionPersistFailed when the durable write fails (webhook must retry)', async () => {
  const orderRef = { id: 'ord_settle_3' };
  const payments = [{ id: 'pay_1', attributes: { status: 'paid', amount: 15000, currency: 'PHP' } }];
  const failingRecord = async () => { throw new Error('firestore unavailable'); };

  // Amount-mismatch branch (verify_callable / checkout_reuse sources).
  const mismatch = await settleVerifiedPaidSession(
    {
      orderRef, orderDocId: 'ord_settle_3', sessionId: 'cs_2', payments,
      referenceNumber: 'LU-3', source: 'verify_callable', expectedTotalPhp: 200,
    },
    { db: {}, markPaid: async () => { throw new Error('must not run'); }, recordException: failingRecord },
  );
  assert.strictEqual(mismatch.status, 'amount_mismatch');
  assert.strictEqual(mismatch.exceptionPersistFailed, true);

  // Refusal branch (webhook source): the outcome stays 'refused' so callers
  // keep today's handling, but the webhook maps the flag to a 500 retry.
  const refused = await settleVerifiedPaidSession(
    { orderRef, orderDocId: 'ord_settle_3', sessionId: 'cs_2', payments, referenceNumber: 'LU-3', source: 'webhook' },
    {
      db: {},
      markPaid: async (_ref, _pid, _refNo, _sid, _amt, opts) => {
        opts?.onRefusal?.({ reason: 'paid_amount_mismatch' });
        return { transitioned: false, alreadyPaid: false };
      },
      recordException: failingRecord,
    },
  );
  assert.strictEqual(refused.status, 'refused');
  assert.strictEqual(refused.exceptionPersistFailed, true);

  // Invalid-amount branch: no integer paid amount at all.
  const invalid = await settleVerifiedPaidSession(
    {
      orderRef, orderDocId: 'ord_settle_3', sessionId: 'cs_2',
      payments: [{ id: 'pay_1', attributes: { status: 'paid', currency: 'PHP' } }],
      referenceNumber: 'LU-3', source: 'webhook',
    },
    { db: {}, markPaid: async () => ({ transitioned: true, alreadyPaid: false }), recordException: failingRecord },
  );
  assert.strictEqual(invalid.status, 'invalid_amount');
  assert.strictEqual(invalid.exceptionPersistFailed, true);

  // D3: a currency-rejected payment keeps its paid amount and names the
  // currency failure in the recorded exception (not "no integer paid amount").
  let captured = null;
  const currencyRejected = await settleVerifiedPaidSession(
    {
      orderRef, orderDocId: 'ord_settle_4', sessionId: 'cs_3',
      payments: [{ id: 'pay_2', attributes: { status: 'paid', amount: 15000 } }],
      referenceNumber: 'LU-4', source: 'webhook',
    },
    {
      db: {},
      markPaid: async () => ({ transitioned: true, alreadyPaid: false }),
      recordException: async (_database, entry) => { captured = entry; },
    },
  );
  assert.strictEqual(currencyRejected.status, 'invalid_amount');
  assert.strictEqual(currencyRejected.paidCentavos, null);
  assert.strictEqual(captured.paidCentavos, 15000, 'raw paid amount stays visible to staff');
  assert.match(captured.reason, /15000 centavos in \(missing\) \(not PHP\)/);
});

test('markOrderPaidOnce settles a session rotated out of the retention list only when bindings are verified', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const origGetFirestore = firestoreMod.getFirestore;
  const mkTx = (data) => ({
    get: async () => ({ exists: true, data: () => ({ ...data }) }),
    set() {},
    update() {},
  });
  // Paid session cs_old is neither bound, initial, nor in the retained list.
  const orderData = {
    paymentStatus: 'AWAITING_PAYMENT',
    checkoutSessionId: 'cs_new',
    initialCheckoutSessionId: 'cs_first',
    checkoutSessionIds: ['cs_a', 'cs_b'],
    verifiedTotal: 150,
    totalAmount: 150,
  };
  try {
    firestoreMod.getFirestore = () => ({
      runTransaction: (fn) => fn(mkTx(orderData)),
      collection: () => ({ doc: () => ({}) }),
    });
    const refused = await markOrderPaidOnce({ id: 'ord_rot' }, 'pay_1', '', 'cs_old', 15000);
    assert.deepStrictEqual(refused, { transitioned: false, alreadyPaid: false }, 'unverified caller still refuses a rotated session');
    const applied = await markOrderPaidOnce(
      { id: 'ord_rot' }, 'pay_1', '', 'cs_old', 15000,
      { bindingsVerified: true },
    );
    assert.deepStrictEqual(applied, { transitioned: true, alreadyPaid: false }, 'API-verified binding settles despite rotation');
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('settleVerifiedPaidSession forwards bindingsVerified to markOrderPaidOnce', async () => {
  const payments = [{ id: 'pay_1', attributes: { status: 'paid', amount: 15000, currency: 'PHP' } }];
  let seenOpts;
  const outcome = await settleVerifiedPaidSession(
    {
      orderRef: { id: 'ord_settle_2' }, orderDocId: 'ord_settle_2', sessionId: 'cs_old',
      payments, referenceNumber: 'LU-2', source: 'webhook', bindingsVerified: true,
    },
    {
      db: {},
      markPaid: async (_ref, _pid, _refNo, _sid, _amt, opts) => {
        seenOpts = opts;
        return { transitioned: true, alreadyPaid: false };
      },
      recordException: async () => {},
    },
  );
  assert.strictEqual(outcome.status, 'applied');
  assert.strictEqual(seenOpts?.bindingsVerified, true);
});
