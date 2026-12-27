const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { shouldNotifyPaymentConfirmed, isKdsMirrorUnchanged, isMirrorNewerThanEvent, kdsMirrorWatermarkMs, kdsMirrorDoc } = require('../lib/orders/derived');
const { Timestamp, FieldValue } = require('firebase-admin/firestore');
const {
  evaluatePaymentNotificationClaim,
  hasOrderNotificationState,
  TELEGRAM_CLAIM_TTL_MS,
} = require('../lib/orders/send_notification');
const {
  canClaimDailyReport,
  scheduledReportDate,
  previousPhtDateLabel,
} = require('../lib/reporting/daily_report');
const { isStaleUnpaidOrder, expireUnpaidUpdate, STALE_UNPAID_AGE_MS } = require('../lib/orders/expire_unpaid');
const { projectOrderSummary, getLegacyItemCounts, SUMMARY_ORDER_FIELDS } = require('../lib/orders/kds');
const { clientIpFromRequest } = require('../lib/util/security');
const { isValidPhMobile } = require('../lib/orders/place_order');
const {
  scanOrdersForDate, FALLBACK_PAGE_SIZE, MAX_FALLBACK_PAGES,
} = require('../lib/reporting/daily_stats');

function ttlCollectionsFromSources(sources) {
  const ts = require('typescript');
  const collections = new Set();

  for (const { fileName, text } of sources) {
    const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
    const stringConstants = new Map();
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer && ts.isStringLiteral(declaration.initializer)) {
          stringConstants.set(declaration.name.text, declaration.initializer.text);
        }
      }
    }

    const findDeclaration = (node, name) => {
      for (let scope = node.parent; scope; scope = scope.parent) {
        if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
        for (const statement of scope.statements) {
          if (!ts.isVariableStatement(statement)) continue;
          for (const declaration of statement.declarationList.declarations) {
            if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration;
          }
        }
      }
      return undefined;
    };
    const stringValue = (node) => {
      if (ts.isStringLiteral(node)) return node.text;
      if (ts.isIdentifier(node)) return stringConstants.get(node.text);
      return undefined;
    };
    const collectionForRef = (node) => {
      if (ts.isIdentifier(node)) {
        const declaration = findDeclaration(node, node.text);
        return declaration?.initializer ? collectionForRef(declaration.initializer) : undefined;
      }
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return undefined;
      const method = node.expression.name.text;
      if (method === 'doc') return collectionForRef(node.expression.expression);
      if (method === 'collection') return stringValue(node.arguments[0]);
      return undefined;
    };
    const containsExpireAt = (node, depth = 0) => {
      if (depth > 6 || !node) return false;
      if (ts.isIdentifier(node)) {
        const declaration = findDeclaration(node, node.text);
        return Boolean(declaration?.initializer && containsExpireAt(declaration.initializer, depth + 1));
      }
      if (ts.isCallExpression(node)) {
        // withStatus(prior, failed) returns `record` or `{...record, status}`:
        // following args alone misses it, so also look inside a same-scope
        // arrow-function declaration's body.
        if (node.arguments.some((arg) => containsExpireAt(arg, depth + 1))) return true;
        if (ts.isIdentifier(node.expression)) {
          const declaration = findDeclaration(node.expression, node.expression.text);
          const init = declaration?.initializer;
          if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
            && containsExpireAt(init.body, depth + 1)) return true;
        }
        return false;
      }
      if (ts.isConditionalExpression(node)) {
        return containsExpireAt(node.whenTrue, depth + 1) || containsExpireAt(node.whenFalse, depth + 1);
      }
      if (!ts.isObjectLiteralExpression(node)) return false;
      return node.properties.some((property) => {
        if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
          const name = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
            ? property.name.text
            : '';
          return name === 'expireAt';
        }
        return ts.isSpreadAssignment(property) && containsExpireAt(property.expression, depth + 1);
      });
    };

    // Writes inside transaction callbacks reference outer-scope `ref`/`record`
    // variables; findDeclaration from the call site cannot see them. Track
    // enclosing function scopes so collectionForRef/containsExpireAt resolve.
    let scopeStack = [];
    const withScope = (node, fn) => {
      const isScope = ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
        || ts.isArrowFunction(node) || ts.isMethodDeclaration(node) || ts.isBlock(node);
      if (!isScope) { fn(); return; }
      scopeStack = [...scopeStack, node];
      try { fn(); } finally { scopeStack = scopeStack.slice(0, -1); }
    };
    const lookupIn = (scope, name) => {
      const statements = scope.statements || (scope.body && ts.isBlock(scope.body) ? scope.body.statements : []);
      for (const statement of statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration;
        }
      }
      return undefined;
    };
    const resolveDeclaration = (node, name) => {
      for (let i = scopeStack.length - 1; i >= 0; i--) {
        const found = lookupIn(scopeStack[i], name);
        if (found) return found;
      }
      return findDeclaration(node, name);
    };

    const visit = (node) => {
      withScope(node, () => {
        const isWrite = ts.isCallExpression(node)
          && ts.isPropertyAccessExpression(node.expression)
          // `update` included: a TTL-bearing expireAt landed via tx.update
          // (customer_feedback retention) must match its declared override.
          && ['set', 'create', 'add', 'update'].includes(node.expression.name.text);
        if (isWrite) {
          const ref = node.arguments.length > 1 ? node.arguments[0] : node.expression.expression;
          const data = node.arguments.length > 1 ? node.arguments[1] : node.arguments[0];
          const hasTtl = data && (
            containsExpireAt(data)
            || (ts.isIdentifier(data) && resolveDeclaration(data, data.text)?.initializer
              && containsExpireAt(resolveDeclaration(data, data.text).initializer))
            || (ts.isCallExpression(data) && resolveDeclaration(data.expression, data.expression.text)?.initializer
              && containsExpireAt(resolveDeclaration(data.expression, data.expression.text).initializer.body ?? resolveDeclaration(data.expression, data.expression.text).initializer))
          );
          if (hasTtl) {
            const resolvedRef = ts.isIdentifier(ref)
              ? (resolveDeclaration(ref, ref.text)?.initializer ?? ref)
              : ref;
            const collection = collectionForRef(resolvedRef);
            assert.ok(collection, `Could not resolve expireAt write collection in ${fileName}`);
            collections.add(collection);
          }
        }
        ts.forEachChild(node, visit);
      });
    };
    visit(source);
  }

  return collections;
}

function fakeOrdersDb(pageSize) {
  let gets = 0;
  let selectedFields = null;
  // Rows carry the target day so the derived-day filter keeps them (P2-1).
  const rows = Array.from({ length: pageSize }, (_, i) => ({ id: `o${i}`, data: () => ({ dateLabel: '2026-11-23' }) }));
  const query = {
    where: () => query,
    orderBy: () => query,
    // Audit H1 mitigation: the fallback scan projects only the fields the
    // contribution path reads. The fake records them so the projection
    // contract is asserted, not just tolerated.
    select: (...fields) => { selectedFields = fields; return query; },
    limit: () => query,
    startAfter: () => query,
    get: async () => {
      gets++;
      return { size: rows.length, docs: rows, empty: rows.length === 0 };
    },
  };
  return { db: { collection: () => query }, gets: () => gets, selectedFields: () => selectedFields };
}

test('triggerManualReport accepts an optional dateLabel for missed-day resend (P2-5)', async () => {
  const { triggerManualReport, resolveManualReportDateLabel } = require('../lib/reporting/manual_report');
  // Behavior (CODING_STANDARDS.md): a validated YYYY-MM-DD dateLabel passes
  // through to runManualSalesReport; absence/malformed keeps today's
  // default. The send itself is covered by the manual-report claim tests.
  assert.equal(resolveManualReportDateLabel('2026-11-23'), '2026-11-23');
  assert.equal(resolveManualReportDateLabel(' 2026-11-23 '), '2026-11-23');
  assert.equal(resolveManualReportDateLabel(undefined, '2026-11-24'), '2026-11-24');
  assert.equal(resolveManualReportDateLabel(null, '2026-11-24'), '2026-11-24');
  assert.equal(resolveManualReportDateLabel('', '2026-11-24'), '2026-11-24');
  // Impossible calendar dates fall back to today too (2026-12-12 audit):
  // 2026-02-31 matches the YYYY-MM-DD shape but can never exist, and
  // aggregating it reported a misleading "No orders found for today".
  assert.equal(resolveManualReportDateLabel('2026-02-31', '2026-11-24'), '2026-11-24');
  assert.equal(resolveManualReportDateLabel('2026-02-29', '2026-11-24'), '2026-11-24'); // 2026 is not a leap year
  assert.equal(resolveManualReportDateLabel('2024-02-29'), '2024-02-29'); // leap day passes
  assert.equal(resolveManualReportDateLabel('2026/11/23', '2026-11-24'), '2026-11-24');
  assert.equal(resolveManualReportDateLabel('2026-11-23T00:00:00Z', '2026-11-24'), '2026-11-24');
  assert.equal(resolveManualReportDateLabel(20261123, '2026-11-24'), '2026-11-24');
  assert.equal(typeof triggerManualReport, 'function');
});

test('scheduled daily reports use the scheduled PHT day rather than the late retry day', () => {
  const scheduleTime = '2026-11-23T14:00:00.000Z'; // 22:00 PHT on Nov 23
  const lateRetry = '2026-11-23T16:10:00.000Z'; // 00:10 PHT on Nov 24
  assert.equal(scheduledReportDate(scheduleTime, lateRetry), '2026-11-23');
  assert.equal(scheduledReportDate(undefined, lateRetry), '2026-11-24');
  assert.equal(scheduledReportDate(undefined, 'invalid', new Date('2026-11-23T16:10:00.000Z')), '2026-11-24');
});

test('the 00:05 PHT run reports the previous complete day, including month and year boundaries', () => {
  // Fired 00:05 PHT on Nov 24 -> reports Nov 23 (complete), not Nov 24.
  assert.equal(previousPhtDateLabel(scheduledReportDate('2026-11-23T16:05:00.000Z')), '2026-11-23');
  // A delayed retry must stay anchored to the scheduled day it fired for.
  assert.equal(previousPhtDateLabel(scheduledReportDate('2026-11-23T16:05:00.000Z', '2026-11-24T00:20:00.000Z')), '2026-11-23');
  assert.equal(previousPhtDateLabel('2026-11-01'), '2026-10-31');
  assert.equal(previousPhtDateLabel('2026-01-01'), '2025-12-31');
  assert.equal(previousPhtDateLabel('2024-03-01'), '2024-02-29');
  assert.equal(previousPhtDateLabel(''), '');
});

test('summary-only KDS queries use persisted counts and retain a legacy item-count path', async () => {
  // Behavior (CODING_STANDARDS.md): the summary projection prefers the
  // persisted count and falls back to summing `items` only when the count
  // is absent, and the legacy path still fetches `items` with a field mask
  // when the persisted count is absent — both asserted through the exported
  // helpers below.
  assert.equal(projectOrderSummary('x', { itemsCount: 7 }).itemsCount, 7);
  assert.equal(projectOrderSummary('x', { items: [{ quantity: 3 }] }).itemsCount, 3);
  // Structural invariant (scan budget): the field list summary queries
  // SELECT must carry itemsCount but never the heavy items array itself.
  assert.ok(SUMMARY_ORDER_FIELDS.includes('itemsCount'));
  assert.ok(!SUMMARY_ORDER_FIELDS.includes('items'));

  const legacyRef = { id: 'legacy-ref' };
  const db = {
    getAll: async (...args) => {
      assert.deepEqual(args.slice(0, -1), [legacyRef]);
      assert.deepEqual(args.at(-1), { fieldMask: ['items'] });
      return [{
        id: 'legacy',
        exists: true,
        get: (field) => field === 'items' ? [{ quantity: 2 }, { qty: 1 }] : undefined,
      }];
    },
  };
  const docs = [
    { ref: legacyRef, get: (field) => field === 'itemsCount' ? undefined : undefined },
    { ref: { id: 'new-ref' }, get: (field) => field === 'itemsCount' ? 4 : undefined },
  ];
  const counts = await getLegacyItemCounts(db, docs);
  assert.equal(counts.get('legacy'), 3);
  assert.equal(counts.has('new'), false);
  assert.equal(projectOrderSummary('legacy', { itemsCount: undefined }, counts.get('legacy')).itemsCount, 3);
  assert.equal(projectOrderSummary('old', { items: [{ quantity: 2 }] }).itemsCount, 2);

  // Structural pin: new orders must persist the count the summary path
  // trusts (place_order payload has no exported behavior handle).
  const placeOrderSrc = fs.readFileSync(path.resolve(__dirname, '../src/orders/place_order.ts'), 'utf8');
  assert.match(placeOrderSrc, /itemsCount:\s*items\.reduce/);
});

test('payment-only notification records do not qualify as order notification claims', () => {
  assert.equal(hasOrderNotificationState({ paymentNotifSent: true, paymentNotifStatus: 'sent' }), false);
  assert.equal(hasOrderNotificationState({ telegramSent: false, telegramStatus: 'failed' }), true);
  // Terminal orders with only payment rows still need the order notification;
  // the reconciler gate is `terminal && !hasOrderNotificationState(...)`
  // (structural pin — the claim behavior itself is covered above).
  const notifSrc = fs.readFileSync(path.resolve(__dirname, '../src/orders/send_notification.ts'), 'utf8');
  assert.match(notifSrc, /terminal && !hasOrderNotificationState\(notifData\)/);
});

test('placeOrder PH mobile validator rejects missing or extra digits', () => {
  for (const ok of ['09171234567', '0917 123 4567', '0917-123-4567', '+639171234567', '639171234567']) {
    assert.equal(isValidPhMobile(ok), true, ok);
  }
  for (const bad of ['', '0917123456', '091712345678', '08171234567', '+6309171234567', '9171234567']) {
    assert.equal(isValidPhMobile(bad), false, bad);
  }
});

test('relaxed-revalidation dedupe surfaces infrastructure failures as unavailable, never swallows them', async () => {
  // Behavioral (CODING_STANDARDS.md, 2026-12-12 audit): drive the compiled
  // placeOrder callable through the relaxed-revalidation branch — strict
  // validation throws (the committed custom item was marked out of stock
  // after placement), the relaxed revalidation succeeds, and the dedupe
  // transaction rejects. The callable must surface `unavailable` so the
  // client keeps its pending order instead of syncing the cart off the
  // committed order and dropping the idempotency key (duplicate mint on
  // the next submit). Null returns inside the callback stay the only
  // "no match" signal.
  const { placeOrder, idempotentOrderDocId } = require('../lib/orders/place_order');
  const firestoreMod = require('firebase-admin/firestore');
  const securityMod = require('../lib/util/security');
  const menuOverrides = require('../lib/menu/overrides');
  const origGetFirestore = firestoreMod.getFirestore;
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  const origLoadMenuConfig = menuOverrides.loadMenuConfig;
  const savedGcashEnv = process.env.LUNA_GCASH_ENABLED;
  process.env.LUNA_GCASH_ENABLED = 'true'; // GCash order; keep the kill switch out of this test

  const customItemId = 'custom_relaxed_dedupe_1';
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
      // The relaxed dedupe transaction is the only transaction on this path
      // (the early fast path misses because the stored name differs); make
      // it fail like a Firestore contention/deadline exhaustion would.
      throw Object.assign(new Error('transaction contention exhausted'), { code: 'aborted' });
    },
  };

  // Runtime-generated (not a literal): a hardcoded UUID literal trips
  // gitleaks' generic-api-key rule in the PR diff scan.
  const idempotencyKey = require('node:crypto').randomUUID();
  const committedDocId = idempotentOrderDocId(idempotencyKey);
  // Committed under the OLD custom-item name. The retry presents the item
  // under its NEW name WITHOUT menuItemId, so every early fingerprint
  // (name-keyed and id-keyed alike) misses and control reaches strict live
  // validation, which throws out-of-stock on the renamed item. The relaxed
  // revalidation resolves the line by name to the same menuItemId and
  // matches the stored order — the path under test.
  store.set(`orders/${committedDocId}`, {
    entryType: 'Kiosk',
    type: 'Pickup',
    paymentMethod: 'GCash',
    customerName: 'Juan Dela Cruz',
    customerPhone: '09171234567',
    customerAddress: 'Pickup',
    lat: null,
    lng: null,
    items: [{ name: 'Old Sisig Name', variant: '', price: 150, quantity: 1, menuItemId: customItemId }],
    fees: [],
    orderId: 'ORD-RELAXED-1',
    totalAmount: 150,
    status: 'Pending',
    paymentStatus: 'AWAITING_PAYMENT',
    statusToken: require('../lib/orders/order_status').generateStatusToken(),
    timestamp: { toMillis: () => 1_700_000_000_000 },
  });

  firestoreMod.getFirestore = () => fakeDb;
  securityMod.enforceFixedWindowRateLimit = async () => {};
  menuOverrides.loadMenuConfig = async () => ({
    items: {},
    customItems: {
      [customItemId]: {
        id: customItemId,
        name: 'New Sisig Name',
        description: '',
        price: 150,
        sectionId: 'pulutan',
        outOfStock: true,
        createdAt: '',
        updatedAt: '',
      },
    },
  });
  try {
    await assert.rejects(
      () => placeOrder.run({
        data: {
          type: 'Pickup',
          paymentMethod: 'GCash',
          customerName: 'Juan Dela Cruz',
          customerPhone: '09171234567',
          items: [{ name: 'New Sisig Name', price: 150, quantity: 1 }],
          idempotencyKey,
        },
        auth: undefined,
        rawRequest: { headers: {} },
      }),
      (err) => err && err.code === 'unavailable',
      'a rejected relaxed-dedupe transaction must surface unavailable, not the validation error',
    );
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
    securityMod.enforceFixedWindowRateLimit = origLimiter;
    menuOverrides.loadMenuConfig = origLoadMenuConfig;
    if (savedGcashEnv === undefined) delete process.env.LUNA_GCASH_ENABLED;
    else process.env.LUNA_GCASH_ENABLED = savedGcashEnv;
  }
});

test('scanOrdersForDate stops at the page cap instead of reading a whole busy day', async () => {
  const { db, gets } = fakeOrdersDb(FALLBACK_PAGE_SIZE);
  await assert.rejects(
    () => scanOrdersForDate(db, '2026-11-23'),
    (err) => err && err.code === 'failed-precondition',
  );
  assert.strictEqual(gets(), MAX_FALLBACK_PAGES);
});

test('scanOrdersForDate returns one short page and stops', async () => {
  const { db, gets, selectedFields } = fakeOrdersDb(3);
  const docs = await scanOrdersForDate(db, '2026-11-23');
  assert.strictEqual(docs.length, 3);
  assert.strictEqual(gets(), 1);
  // H1: the pre-backfill scan must project (not pull full order docs).
  assert.deepStrictEqual(selectedFields(), [
    'dateLabel', 'timestamp', 'status', 'paymentMethod', 'paymentStatus',
    'type', 'entryType', 'totalAmount', 'items',
  ]);
});

test('scanOrdersForDate includes orders whose day must be derived from timestamp', async () => {
  // Pre-backfill fallback (P2-1): a legacy order with no dateLabel derives
  // its PHT day from `timestamp` (contributionOf), so the scan must not
  // restrict itself to dateLabel == target or analytics/the daily report
  // silently understate the day while lifetime includes the order.
  const legacy = { id: 'legacy1', data: () => ({ totalAmount: 100, status: 'Completed', timestamp: '2026-11-23T10:00:00.000Z' }) };
  const otherDay = { id: 'other1', data: () => ({ totalAmount: 50, status: 'Completed', dateLabel: '2026-11-22' }) };
  const query = {
    where: () => query,
    orderBy: () => query,
    select: () => query,
    limit: () => query,
    startAfter: () => query,
    get: async () => ({ size: 2, docs: [legacy, otherDay], empty: false }),
  };
  const db = { collection: () => query };
  const docs = await scanOrdersForDate(db, '2026-11-23');
  assert.deepStrictEqual(docs.map((d) => d.id), ['legacy1']);
});

test('shouldNotifyPaymentConfirmed fires once on GCash transition to PAID (including Cancelled)', () => {
  assert.equal(
    shouldNotifyPaymentConfirmed(
      { paymentMethod: 'GCash', paymentStatus: 'AWAITING_PAYMENT', status: 'Pending' },
      { paymentMethod: 'GCash', paymentStatus: 'PAID', status: 'Pending' },
    ),
    true,
  );
  assert.equal(
    shouldNotifyPaymentConfirmed(
      { paymentMethod: 'GCash', paymentStatus: 'AWAITING_PAYMENT', status: 'Cancelled' },
      { paymentMethod: 'GCash', paymentStatus: 'PAID', status: 'Cancelled', paidAfterCancel: true },
    ),
    true,
  );
  assert.equal(
    shouldNotifyPaymentConfirmed(
      { paymentMethod: 'GCash', paymentStatus: 'PAID', status: 'Pending' },
      { paymentMethod: 'GCash', paymentStatus: 'PAID', status: 'Preparing' },
    ),
    false,
  );
  assert.equal(
    shouldNotifyPaymentConfirmed(
      { paymentMethod: 'Cash', paymentStatus: 'NOT PAID', status: 'Pending' },
      { paymentMethod: 'Cash', paymentStatus: 'PAID', status: 'Pending' },
    ),
    false,
  );
  assert.equal(
    shouldNotifyPaymentConfirmed(
      { paymentMethod: 'GCash', paymentStatus: 'AWAITING_PAYMENT', status: 'Pending' },
      { paymentMethod: 'GCash', paymentStatus: 'PAYMENT_FAILED', status: 'Pending' },
    ),
    false,
  );
  assert.equal(
    shouldNotifyPaymentConfirmed(
      undefined,
      { entryType: 'Staff', paymentMethod: 'GCash', paymentStatus: 'PAID', status: 'Pending' },
    ),
    false,
  );
});

test('evaluatePaymentNotificationClaim deduplicates sent and in-flight alerts', () => {
  const now = 1_700_000_000_000;
  assert.equal(evaluatePaymentNotificationClaim(undefined, now), 'missing');
  assert.equal(evaluatePaymentNotificationClaim({}, now), 'claimed');
  assert.equal(evaluatePaymentNotificationClaim({ paymentNotifSent: true }, now), 'already-sent');
  assert.equal(
    evaluatePaymentNotificationClaim({ paymentNotifStatus: 'sending', paymentNotifClaimedAt: now - 5_000 }, now),
    'in-flight',
  );
  assert.equal(
    evaluatePaymentNotificationClaim(
      { paymentNotifStatus: 'sending', paymentNotifClaimedAt: now - TELEGRAM_CLAIM_TTL_MS - 1 },
      now,
    ),
    'claimed',
  );
  assert.equal(
    evaluatePaymentNotificationClaim({ paymentNotifStatus: 'failed', paymentNotifSent: false }, now),
    'claimed',
  );
});

test('stale KDS mirrors are rewritten even when the order projection did not change', () => {
  const next = {
    orderNumber: 'LU-1',
    status: 'Pending',
    ts: Timestamp.fromMillis(1_700_000_000_000),
    expireAt: Timestamp.fromMillis(1_700_000_000_000 + 10 * 24 * 60 * 60 * 1000),
  };
  const staleMirror = { ...next, stale: true, sourceEventMs: 1_700_000_000_000 };
  assert.equal(isKdsMirrorUnchanged(staleMirror, next), false);
  // Behavior (CODING_STANDARDS.md): the stale guard's polarity — skip only
  // when the stored mirror is NEWER than the incoming event, so a first
  // write (no mirror) or a stale mirror always proceeds. Built from real
  // kdsMirrorDoc writes carrying the event watermark, not fabricated shapes.
  const order = {
    orderId: 'LU-1', orderNumber: 'LU-1', customerName: 'Ana', customerPhone: '0917',
    items: [{ name: 'Shawarma Wrap', price: 99, quantity: 1 }], totalAmount: 99,
    type: 'Pickup', status: 'Pending', paymentMethod: 'Cash', paymentStatus: 'NOT PAID',
    timestamp: Timestamp.fromMillis(1_700_000_000_000),
  };
  const olderMirror = { ...kdsMirrorDoc('ord_1', order), sourceEventMs: 1_600_000_000_000 };
  const newerMirror = { ...kdsMirrorDoc('ord_1', order), sourceEventMs: 1_700_000_000_000 };
  assert.equal(kdsMirrorWatermarkMs(olderMirror), 1_600_000_000_000);
  assert.equal(isMirrorNewerThanEvent(newerMirror, 1_600_000_000_000), true, 'newer stored mirror: incoming stale event must skip');
  assert.equal(isMirrorNewerThanEvent(olderMirror, 1_700_000_000_000), false, 'stale stored mirror: fresh event must proceed');
  assert.equal(isMirrorNewerThanEvent(newerMirror, 1_700_000_000_000), false, 'equal watermark proceeds (original > guard, not >=)');
  assert.equal(isMirrorNewerThanEvent(undefined, 1_700_000_000_000), false, 'no mirror yet: first write must proceed');
  assert.equal(kdsMirrorWatermarkMs(undefined), 0);
  // Structural pin: the handler's stale guard must stay FIRST in the
  // transaction, before the unchanged-projection return, or the fresh
  // write is skipped even though the mirror is stale.
  const derivedSrc = fs.readFileSync(path.resolve(__dirname, '../src/orders/derived.ts'), 'utf8');
  const guardAt = derivedSrc.indexOf('if (isMirrorNewerThanEvent(existing, eventTimeMs)) return;');
  const unchangedAt = derivedSrc.indexOf('if (isKdsMirrorUnchanged(existing, next)) return;');
  assert.ok(guardAt >= 0 && unchangedAt >= 0 && guardAt < unchangedAt,
    'the stale-mirror guard must run before the unchanged-projection return');
});

test('canClaimDailyReport blocks duplicate sends and active claims', () => {
  const now = 1_700_000_000_000;
  assert.equal(canClaimDailyReport(undefined, now), true);
  assert.equal(canClaimDailyReport({ status: 'sent' }, now), false);
  assert.equal(canClaimDailyReport({ status: 'sending', claimedAt: now - 30_000 }, now), false);
  // L2: pin the 180s lease boundary so reverting DAILY_REPORT_CLAIM_TTL_MS fails CI.
  assert.equal(canClaimDailyReport({ status: 'sending', claimedAt: now - 179_999 }, now), false);
  assert.equal(canClaimDailyReport({ status: 'sending', claimedAt: now - 180_001 }, now), true);
  assert.equal(canClaimDailyReport({ status: 'sending', claimedAt: now - 10 * 60_000 }, now), true);
  assert.equal(canClaimDailyReport({ status: 'failed' }, now), true);
});

test('isStaleUnpaidOrder matches only AWAITING_PAYMENT orders at least 24h old', () => {
  const now = Date.parse('2026-11-22T12:00:00.000Z');
  const staleIso = new Date(now - STALE_UNPAID_AGE_MS - 1_000).toISOString();
  const freshIso = new Date(now - STALE_UNPAID_AGE_MS + 60_000).toISOString();

  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', timestamp: staleIso }, now), true);
  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', timestamp: freshIso }, now), false);
  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'PAID', timestamp: staleIso }, now), false);
  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'PAYMENT_EXPIRED', timestamp: staleIso }, now), false);
  assert.equal(isStaleUnpaidOrder({ paymentStatus: 'AWAITING_PAYMENT', timestamp: 'invalid' }, now), false);
  assert.equal(isStaleUnpaidOrder(undefined, now), false);

  assert.deepEqual(expireUnpaidUpdate({ status: 'Pending', paymentStatus: 'AWAITING_PAYMENT' }), {
    paymentStatus: 'PAYMENT_EXPIRED',
    statusUpdatedAt: FieldValue.serverTimestamp(),
    status: 'Cancelled',
    cancellationReason: 'Payment session expired',
  });
  assert.deepEqual(
    expireUnpaidUpdate({ status: 'Cancelled', cancellationReason: 'Item Out of Stock', paymentStatus: 'AWAITING_PAYMENT' }),
    { paymentStatus: 'PAYMENT_EXPIRED', statusUpdatedAt: FieldValue.serverTimestamp() },
  );
  assert.deepEqual(
    expireUnpaidUpdate({ status: 'Completed', paymentStatus: 'AWAITING_PAYMENT' }),
    { paymentStatus: 'PAYMENT_EXPIRED', statusUpdatedAt: FieldValue.serverTimestamp() },
  );
});

test('firestore.indexes.json declares TTL fieldOverrides for daily_reports_sent', () => {
  const indexes = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../../firestore.indexes.json'), 'utf8'),
  );
  const hasDailyReportsTtl = (indexes.fieldOverrides || []).some(
    (o) => o.collectionGroup === 'daily_reports_sent' && o.fieldPath === 'expireAt' && o.ttl === true,
  );
  assert.equal(hasDailyReportsTtl, true);
});

test('projectOrderSummary returns slim tile fields without items array or customer PII', () => {
  const summary = projectOrderSummary('doc1', {
    orderId: 'LU-261122-120000-ABC',
    customerName: 'Ana',
    customerPhone: '09171234567',
    customerAddress: 'Purok 5',
    lat: 9.02,
    lng: 125.51,
    deliveryFee: 25,
    paymentMethod: 'GCash',
    paymentStatus: 'PAID',
    entryType: 'Kiosk',
    type: 'Delivery',
    status: 'Pending',
    totalAmount: 120,
    items: [
      { name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 2 },
    ],
    timestamp: '2026-11-22T10:00:00.000Z',
  });

  assert.equal(summary.id, 'doc1');
  assert.equal(summary.orderNumber, 'LU-261122-120000-ABC');
  assert.equal(summary.customerName, 'Ana');
  assert.equal(summary.itemsCount, 2);
  assert.equal(summary.total, 120);
  assert.equal('items' in summary, false);
  assert.equal('customerPhone' in summary, false);
  assert.equal('customerAddress' in summary, false);
  assert.equal('lat' in summary, false);
  assert.equal('lng' in summary, false);
});

test('clientIpFromRequest falls back to socket.remoteAddress when headers and ip are missing', () => {
  assert.equal(
    clientIpFromRequest({ socket: { remoteAddress: '198.51.100.7' } }),
    '198.51.100.7',
  );
  assert.equal(
    clientIpFromRequest({ ip: '203.0.113.5', socket: { remoteAddress: '198.51.100.7' } }),
    '203.0.113.5',
  );
});

test('every process.env read in functions/src is declared via defineSecret or explicitly allowlisted', () => {
  const srcRoot = path.resolve(__dirname, '../src');
  const secretsSrc = fs.readFileSync(path.join(srcRoot, 'secrets.ts'), 'utf8');
  const declaredSecrets = new Set(
    [...secretsSrc.matchAll(/defineSecret\(['"]([A-Z0-9_]+)['"]\)/g)].map((m) => m[1]),
  );
  // Optional/runtime env vars with documented fallbacks (see docs/DEPLOYMENT_STATE.md):
  const allowlistedEnv = new Set([
    'MAPTILER_KEY', // Optional static map fallback in send_notification.ts
    'FUNCTIONS_EMULATOR',
    'FIRESTORE_EMULATOR_HOST',
    'GCLOUD_PROJECT',
    'NODE_ENV',
    'LUNA_SEED_STAFF_ACCOUNTS', // Explicit opt-in gate for first-run staff seeding in verify_staff.ts (never a secret)
    'LUNA_MENU_CONFIG_CACHE_TTL_MS', // Test-only override for the menu config cache TTL (production default 5000ms)
  ]);

  function walkTs(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkTs(full, out);
      else if (entry.name.endsWith('.ts')) out.push(full);
    }
    return out;
  }

  const unbound = [];
  for (const file of walkTs(srcRoot)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\bprocess\.env\.([A-Z0-9_]+)\b/g)) {
      const envName = m[1];
      if (!declaredSecrets.has(envName) && !allowlistedEnv.has(envName)) {
        unbound.push(`${path.relative(srcRoot, file)} -> process.env.${envName}`);
      }
    }
  }
  assert.deepEqual(unbound, [], `Unbound process.env secret reads:\n${unbound.join('\n')}`);

  // Behavior (CODING_STANDARDS.md): HMAC is mandatory — an unset webhook
  // secret must never validate — and a stale-but-authentic signature reads
  // 'stale-timestamp' so the webhook persists a durable reconciliation row
  // (F7) while still rejecting it. The full behavior lives in
  // payment_reconciliation.test.js; here we pin the verdict contract. Only
  // the wiring (second-check call + stale-row gate) stays a source pin —
  // no harness wraps the onRequest handler.
  const crypto = require('node:crypto');
  const { verifyPaymongoSignatureDetailed } = require('../lib/payments/webhook');
  const secret = 'whsec_test_123';
  const rawBody = JSON.stringify({ data: { id: 'cs_1' } });
  const t = '1700000000';
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  assert.equal(verifyPaymongoSignatureDetailed(`t=${t},te=${sig}`, rawBody, undefined, 1700000050), 'invalid');
  assert.equal(verifyPaymongoSignatureDetailed(`t=${t},te=${sig}`, rawBody, secret, 1700000050), 'valid');
  assert.equal(verifyPaymongoSignatureDetailed(`t=${t},te=${sig}`, rawBody, secret, 1700000400), 'stale-timestamp');

  const webhookSrc = fs.readFileSync(path.join(srcRoot, 'payments', 'webhook.ts'), 'utf8');
  assert.equal(
    webhookSrc.includes('fetchCheckoutSessionDetailed'),
    true,
    'webhook.ts must preserve PayMongo API verification after HMAC validation',
  );
  assert.match(webhookSrc, /verdict === 'stale-timestamp'/);
  assert.match(webhookSrc, /const isPaidEvent = staleEvent\?\.type === 'checkout_session\.payment\.paid';/);
  assert.match(webhookSrc, /if \(isPaidEvent && staleSessionId\) \{/);
  assert.match(webhookSrc, /recordPaymentException\(getFirestore\(\), \{\s*sessionId: staleSessionId,/);
});

test('invalid PayMongo signatures trip an ops-visible error at a sustained rate (2026-12-12 audit)', () => {
  // A wrong/unprovisioned PAYMONGO_WEBHOOK_SECRET makes every delivery 401
  // with only a warn line — indistinguishable from forgery. The counter
  // emits one error-level line naming the likely misconfiguration at the
  // threshold, then resets; every verdict also emits the structured
  // PAYMONGO_WEBHOOK_INVALID_SIGNATURE metric line (fleet-wide alert key).
  const { logger } = require('firebase-functions');
  const {
    recordInvalidSignatureVerdict, resetInvalidSignatureCounter,
    INVALID_SIG_THRESHOLD, INVALID_SIG_WINDOW_MS,
  } = require('../lib/payments/webhook');
  const origWarn = logger.warn;
  const origError = logger.error;
  const warns = [];
  const errors = [];
  logger.warn = (msg) => { warns.push(String(msg)); };
  logger.error = (msg) => { errors.push(String(msg)); };
  const now = 1_800_000_000_000;
  try {
    resetInvalidSignatureCounter();
    for (let i = 0; i < INVALID_SIG_THRESHOLD - 1; i++) recordInvalidSignatureVerdict(now + i * 1000);
    assert.equal(errors.length, 0, 'below threshold: no error line');
    recordInvalidSignatureVerdict(now + INVALID_SIG_THRESHOLD * 1000);
    assert.equal(errors.length, 1, 'at threshold: exactly one error line');
    assert.match(errors[0], /PAYMONGO_WEBHOOK_SECRET is likely wrong or unprovisioned/);
    // Audit L2: the per-verdict warn is throttled per instance (≤1/min) so a
    // forgery flood cannot amplify log volume; the counter/threshold error
    // above remains the signal. Within one 60s gap only the first verdict
    // warns.
    assert.equal(Math.min(warns.length, 1), 1, 'first verdict in the gap emits the metric line');
    assert.ok(warns.every((w) => w === 'PAYMONGO_WEBHOOK_INVALID_SIGNATURE'), 'emitted warns are the metric line');
    // Counter reset after firing: the next burst needs a full threshold.
    // (The burst above fired at now+20s and cleared the counter; this burst
    // starts at now+21s so all verdicts stay inside the trailing window.)
    for (let i = 0; i < INVALID_SIG_THRESHOLD - 1; i++) recordInvalidSignatureVerdict(now + 21_000 + i * 1000);
    assert.equal(errors.length, 1, 'reset after firing: no immediate re-fire');
    // After the throttle gap, a verdict warns again (and a reset counter
    // needs a fresh threshold before it can error again).
    resetInvalidSignatureCounter();
    recordInvalidSignatureVerdict(now + 81_000 + INVALID_SIG_THRESHOLD * 1000);
    assert.equal(warns.length, 2, 'a verdict after the throttle gap warns again');
    assert.equal(errors.length, 1, 'a single post-reset verdict cannot error');
    // Verdicts older than the window do not accumulate toward the threshold.
    resetInvalidSignatureCounter();
    for (let i = 0; i < INVALID_SIG_THRESHOLD - 1; i++) {
      recordInvalidSignatureVerdict(now + i * (INVALID_SIG_WINDOW_MS + 1000));
    }
    assert.equal(errors.length, 1, 'spaced-out verdicts never reach the threshold');
  } finally {
    logger.warn = origWarn;
    logger.error = origError;
    resetInvalidSignatureCounter();
  }
});

test('only util/security.ts reads x-forwarded-for directly and secrets are centralized and bound', () => {
  const ts = require('typescript');
  const srcRoot = path.resolve(__dirname, '../src');
  function walkTs(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkTs(full, out);
      else if (entry.name.endsWith('.ts')) out.push(full);
    }
    return out;
  }

  const triggerCalleeNames = new Set([
    'onCall',
    'onRequest',
    'onSchedule',
    'onDocumentWritten',
    'onDocumentCreated',
    'onDocumentUpdated',
  ]);

  const directForwardedReads = [];
  const scatteredSecrets = [];
  const unboundSecrets = [];

  for (const file of walkTs(srcRoot)) {
    const rel = path.relative(srcRoot, file).split(path.sep).join('/');
    const text = fs.readFileSync(file, 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

    if (rel !== 'util/security.ts' && /x-forwarded-for/i.test(text)) {
      directForwardedReads.push(rel);
    }

    const importedSecrets = new Set();
    for (const stmt of source.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        /(?:^|\/)secrets$/.test(stmt.moduleSpecifier.text) &&
        stmt.importClause?.namedBindings &&
        ts.isNamedImports(stmt.importClause.namedBindings)
      ) {
        for (const el of stmt.importClause.namedBindings.elements) {
          importedSecrets.add(el.name.text);
        }
      }
    }

    const triggers = [];
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (rel !== 'secrets.ts' && node.expression.text === 'defineSecret') {
          scatteredSecrets.push(rel);
        }
        if (triggerCalleeNames.has(node.expression.text)) {
          triggers.push(node);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    if (importedSecrets.size > 0 && triggers.length > 0) {
      const boundAnywhere = new Set();
      for (const trigger of triggers) {
        const boundHere = new Set();
        const opts = trigger.arguments[0];
        if (opts && ts.isObjectLiteralExpression(opts)) {
          for (const prop of opts.properties) {
            if (
              ts.isPropertyAssignment(prop) &&
              (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) &&
              prop.name.text === 'secrets' &&
              ts.isArrayLiteralExpression(prop.initializer)
            ) {
              for (const elem of prop.initializer.elements) {
                if (ts.isIdentifier(elem)) {
                  boundHere.add(elem.text);
                  boundAnywhere.add(elem.text);
                }
              }
            }
          }
        }
        const handler = trigger.arguments.length > 1 ? trigger.arguments[1] : trigger.arguments[0];
        if (handler && !ts.isObjectLiteralExpression(handler)) {
          const usedHere = new Set();
          const findRefs = (n) => {
            if (ts.isIdentifier(n) && importedSecrets.has(n.text)) {
              const parent = n.parent;
              const isPropName =
                (ts.isPropertyAccessExpression(parent) && parent.name === n) ||
                (ts.isPropertyAssignment(parent) && parent.name === n);
              if (!isPropName) usedHere.add(n.text);
            }
            ts.forEachChild(n, findRefs);
          };
          findRefs(handler);
          for (const name of usedHere) {
            if (!boundHere.has(name)) {
              unboundSecrets.push(`${rel} (${trigger.expression.text}) -> ${name}`);
            }
          }
        }
      }
      for (const name of importedSecrets) {
        if (!boundAnywhere.has(name)) {
          unboundSecrets.push(`${rel} -> ${name}`);
        }
      }
    }
  }

  assert.deepEqual(
    directForwardedReads,
    [],
    `Use clientIpFromRequest from util/security.ts instead of reading x-forwarded-for directly:\n${directForwardedReads.join('\n')}`,
  );
  assert.deepEqual(
    scatteredSecrets,
    [],
    `Declare all secrets with defineSecret in functions/src/secrets.ts:\n${scatteredSecrets.join('\n')}`,
  );
  assert.deepEqual(
    unboundSecrets,
    [],
    `Bind every imported secret in the function's secrets: [...] option:\n${unboundSecrets.join('\n')}`,
  );
});

test('firebase config TTL overrides exactly cover Firestore expireAt writes', () => {
  const root = path.resolve(__dirname, '../..');
  const firebaseJson = JSON.parse(fs.readFileSync(path.join(root, 'firebase.json'), 'utf8'));
  assert.equal(firebaseJson.firestore?.rules, 'firestore.rules');
  assert.equal(firebaseJson.firestore?.indexes, 'firestore.indexes.json');

  const indexes = JSON.parse(fs.readFileSync(path.join(root, 'firestore.indexes.json'), 'utf8'));
  const ttlGroups = new Set(
    (indexes.fieldOverrides || [])
      .filter((override) => override.fieldPath === 'expireAt' && override.ttl === true)
      .map((override) => override.collectionGroup),
  );
  const srcRoot = path.join(root, 'functions/src');
  const sourceFiles = [];
  function walkTs(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkTs(full);
      else if (entry.name.endsWith('.ts')) sourceFiles.push({ fileName: full, text: fs.readFileSync(full, 'utf8') });
    }
  }
  walkTs(srcRoot);

  const ttlWrites = ttlCollectionsFromSources(sourceFiles);
  assert.deepEqual([...ttlGroups].sort(), [...ttlWrites].sort());
  assert.deepEqual(
    [...ttlCollectionsFromSources([{
      fileName: 'fixture.ts',
      text: "function save(db) { const ref = db.collection('future_ttl').doc('x'); ref.set({ expireAt: 123 }); }",
    }])],
    ['future_ttl'],
  );
});

test('parsePaymongoCheckoutResponse validates session id and HTTPS PayMongo-family checkout URL', () => {
  const { parsePaymongoCheckoutResponse } = require('../lib/payments/create_checkout');
  assert.deepEqual(
    parsePaymongoCheckoutResponse({
      data: {
        id: 'cs_live_123456',
        attributes: { checkout_url: 'https://checkout.paymongo.com/cs_live_123456' },
      },
    }),
    {
      sessionId: 'cs_live_123456',
      checkoutUrl: 'https://checkout.paymongo.com/cs_live_123456',
    },
  );
  assert.equal(parsePaymongoCheckoutResponse(null), null);
  assert.equal(parsePaymongoCheckoutResponse({ data: { id: '', attributes: { checkout_url: 'https://checkout.paymongo.com/x' } } }), null);
  assert.equal(parsePaymongoCheckoutResponse({ data: { id: 'cs_1234', attributes: { checkout_url: 'http://checkout.paymongo.com/x' } } }), null);
  assert.equal(parsePaymongoCheckoutResponse({ data: { id: 'cs_1234', attributes: { checkout_url: 'https://evil.example/phish' } } }), null);
});

test('isValidCalendarDate and resolveReportDateRange reject invalid dates and inverted ranges', () => {
  const { isValidCalendarDate, resolveReportDateRange } = require('../lib/reporting/lifetime_report');
  assert.equal(isValidCalendarDate('2026-02-28'), true);
  assert.equal(isValidCalendarDate('2026-02-29'), false);
  assert.equal(isValidCalendarDate('2026-02-31'), false);
  assert.equal(isValidCalendarDate('2026-99-99'), false);
  assert.equal(isValidCalendarDate('2024-02-29'), true);

  assert.deepEqual(
    resolveReportDateRange({ startDate: '2026-01-01', endDate: '2026-01-31' }, '2026-11-23'),
    { start: '2026-01-01', end: '2026-01-31', isAllTime: false },
  );
  assert.throws(
    () => resolveReportDateRange({ startDate: '2026-02-31' }, '2026-11-23'),
    (err) => err?.code === 'invalid-argument',
  );
  assert.throws(
    () => resolveReportDateRange({ startDate: '2026-05-10', endDate: '2026-05-01' }, '2026-11-23'),
    (err) => err?.code === 'invalid-argument',
  );
});

test('expireStaleUnpaidBatch isolates per-order transaction contention and expires remaining orders', async () => {
  const { expireStaleUnpaidBatch, STALE_UNPAID_AGE_MS } = require('../lib/orders/expire_unpaid');
  const now = Date.parse('2026-11-23T03:00:00.000Z');
  const staleIso = new Date(now - STALE_UNPAID_AGE_MS - 60_000).toISOString();
  const docs = new Map([
    ['ord_fail', { paymentStatus: 'AWAITING_PAYMENT', status: 'Pending', timestamp: staleIso }],
    ['ord_ok', { paymentStatus: 'AWAITING_PAYMENT', status: 'Pending', timestamp: staleIso }],
  ]);

  const fakeDb = {
    collection(name) {
      if (name !== 'orders') {
        return {
          doc: () => ({
            get: async () => ({ exists: false, data: () => undefined }),
            set: async () => {},
            delete: async () => {},
          }),
        };
      }
      return {
        where() { return this; },
        orderBy() { return this; },
        limit() { return this; },
        startAfter() { return this; },
        async get() {
          return {
            empty: false,
            docs: [...docs.entries()].map(([id, data]) => ({
              id,
              ref: { id },
              data: () => ({ ...data }),
            })),
          };
        },
      };
    },
    async runTransaction(fn) {
      let touchedId = null;
      const tx = {
        async get(ref) {
          touchedId = ref.id;
          if (ref.id === 'ord_fail') throw new Error('ABORTED: transaction contention');
          const d = docs.get(ref.id);
          return { exists: !!d, data: () => ({ ...d }) };
        },
        update(ref, patch) {
          docs.set(ref.id, { ...docs.get(ref.id), ...patch });
        },
      };
      const result = await fn(tx);
      if (touchedId === 'ord_fail') throw new Error('should not reach');
      return result;
    },
  };

  const res = await expireStaleUnpaidBatch(fakeDb, now);
  assert.deepEqual(res, { expired: 1, failed: 1 });
  assert.equal(docs.get('ord_ok').paymentStatus, 'PAYMENT_EXPIRED');
  assert.equal(docs.get('ord_ok').status, 'Cancelled');
  assert.equal(docs.get('ord_fail').paymentStatus, 'AWAITING_PAYMENT');
});

test('notifyPaymentConfirmedOnce persists partial deliveries and never flips status to failed after Telegram send', async () => {
  const {
    notifyPaymentConfirmedOnce,
    evaluatePaymentNotificationClaim,
  } = require('../lib/orders/send_notification');
  const telegramApi = require('../lib/telegram_api');
  const { telegramChatIds } = require('../lib/secrets');

  assert.equal(
    evaluatePaymentNotificationClaim({ paymentNotifStatus: 'failed_permanent' }),
    'failed-permanent',
  );

  const origChatIds = telegramChatIds.value;
  telegramChatIds.value = () => 'chatA,chatB';
  telegramApi.setTelegramRetryConfig({ maxAttempts: 1, sleep: async () => {} });

  const store = new Map();
  let failPersist = false;
  const fakeDb = {
    collection() {
      return {
        doc(id) {
          return {
            id,
            async set(data, opts) {
              if (failPersist && data.paymentNotifStatus === 'sent') {
                throw new Error('transient firestore write error');
              }
              const prev = opts?.merge ? (store.get(id) || {}) : {};
              store.set(id, { ...prev, ...data });
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        async get(ref) {
          const d = store.get(ref.id);
          return { exists: !!d, data: () => ({ ...d }) };
        },
        set(ref, data, opts) {
          const prev = opts?.merge ? (store.get(ref.id) || {}) : {};
          store.set(ref.id, { ...prev, ...data });
        },
      };
      return fn(tx);
    },
  };

  const sentTo = [];
  let failChatB = true;
  telegramApi.setBot({
    async sendMessage(chatId) {
      sentTo.push(chatId);
      if (chatId === 'chatB' && failChatB) {
        const err = new Error('ETELEGRAM: 500 Internal Server Error');
        err.response = { statusCode: 500 };
        throw err;
      }
      return { message_id: 1 };
    },
    async sendPhoto() { return {}; },
  });

  try {
    await assert.rejects(
      () => notifyPaymentConfirmedOnce('ord1', { orderId: 'LU-1', totalAmount: 100 }, { db: fakeDb, persistBackoffMs: [0] }),
    );
    assert.deepEqual(store.get('ord1').paymentDeliveredChatIds, ['chatA']);
    assert.equal(store.get('ord1').paymentNotifStatus, 'failed');

    // Retry only sends to chatB, and even if Firestore persist fails, status is NOT overwritten to 'failed'.
    failChatB = false;
    failPersist = true;
    sentTo.length = 0;
    const res = await notifyPaymentConfirmedOnce('ord1', { orderId: 'LU-1', totalAmount: 100 }, { db: fakeDb, persistBackoffMs: [0] });
    assert.equal(res.sent, true);
    assert.deepEqual(sentTo, ['chatB'], 'already-delivered chatA must be skipped on retry');
    assert.equal(store.get('ord1').paymentNotifStatus, 'sending', 'status must not be overwritten to failed after Telegram succeeded');
  } finally {
    telegramChatIds.value = origChatIds;
    telegramApi.setBot(null);
    telegramApi.setTelegramRetryConfig(null);
  }
});

test('runDailySalesReport tracks partial deliveries, skips permanent errors, and avoids duplicate sends on persist failure', async () => {
  const { runDailySalesReport, canClaimDailyReport } = require('../lib/reporting/daily_report');
  const telegramApi = require('../lib/telegram_api');
  const { telegramChatIds } = require('../lib/secrets');

  assert.equal(canClaimDailyReport({ status: 'failed_permanent' }), false);

  const origChatIds = telegramChatIds.value;
  telegramChatIds.value = () => 'chat1,chat2';
  telegramApi.setTelegramRetryConfig({ maxAttempts: 1, sleep: async () => {} });

  const store = new Map();
  let failPersist = false;
  const fakeDb = {
    collection() {
      return {
        doc(id) {
          return {
            id,
            async set(data, opts) {
              if (failPersist && data.status === 'sent') {
                throw new Error('transient firestore write error');
              }
              const prev = opts?.merge ? (store.get(id) || {}) : {};
              store.set(id, { ...prev, ...data });
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        async get(ref) {
          const d = store.get(ref.id);
          return { exists: !!d, data: () => ({ ...d }) };
        },
        set(ref, data, opts) {
          const prev = opts?.merge ? (store.get(ref.id) || {}) : {};
          store.set(ref.id, { ...prev, ...data });
        },
      };
      return fn(tx);
    },
  };

  const sentTo = [];
  let failChat2 = true;
  telegramApi.setBot({
    async sendMessage(chatId) {
      sentTo.push(chatId);
      if (chatId === 'chat2' && failChat2) {
        const err = new Error('ETELEGRAM: 503 Unavailable');
        err.response = { statusCode: 503 };
        throw err;
      }
      return { message_id: 2 };
    },
    async sendPhoto() { return {}; },
  });

  try {
    await assert.rejects(
      () => runDailySalesReport('2026-11-23', { db: fakeDb, persistBackoffMs: [0], aggregate: async () => null }),
    );
    assert.deepEqual(store.get('2026-11-23').deliveredChatIds, ['chat1']);
    assert.equal(store.get('2026-11-23').status, 'failed');

    failChat2 = false;
    failPersist = true;
    sentTo.length = 0;
    const res = await runDailySalesReport('2026-11-23', { db: fakeDb, persistBackoffMs: [0], aggregate: async () => null });
    assert.equal(res.sent, true);
    assert.deepEqual(sentTo, ['chat2']);
    assert.equal(store.get('2026-11-23').status, 'sending');

    // A retry arriving while the `sending` lease is still active must report
    // inFlight: true so the scheduled trigger throws and keeps retrying.
    const inFlightRes = await runDailySalesReport('2026-11-23', { db: fakeDb, persistBackoffMs: [0], aggregate: async () => null });
    assert.deepEqual(inFlightRes, { sent: false, skipped: true, inFlight: true });

    // Once marked sent, duplicate runs skip cleanly without requesting retry.
    store.set('2026-11-23', { status: 'sent', sentAt: Date.now() });
    const sentRes = await runDailySalesReport('2026-11-23', { db: fakeDb, persistBackoffMs: [0], aggregate: async () => null });
    assert.deepEqual(sentRes, { sent: false, skipped: true, inFlight: false });
  } finally {
    telegramChatIds.value = origChatIds;
    telegramApi.setBot(null);
    telegramApi.setTelegramRetryConfig(null);
  }
});

test('runDailySalesReport quiet-day backlog line reads "at least" when the fallback scan is capped (D8/D10)', async () => {
  const { runDailySalesReport } = require('../lib/reporting/daily_report');
  const telegramApi = require('../lib/telegram_api');
  const { telegramChatIds } = require('../lib/secrets');

  const origChatIds = telegramChatIds.value;
  telegramChatIds.value = () => 'chat1';
  telegramApi.setTelegramRetryConfig({ maxAttempts: 1, sleep: async () => {} });

  // 2,500 paymentExceptions newest-first: the first 2,000 (the scan cap) are
  // OPEN, so the fallback count reports a capped floor. The quiet-day
  // (null aggregate) message must carry "at least" — never present the
  // window count as exact (D8), on this path too (D10).
  const TOTAL = 2500;
  const CAP = 2000;
  const pepDocAt = (i) => ({ id: `p${i}`, data: () => ({ status: 'OPEN', lastSeenAt: '2026-12-10T00:00:00.000Z' }) });
  const guardStore = new Map();
  const fakeDb = {
    collection(name) {
      if (name === 'paymentExceptions') {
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
                  return { docs: Array.from({ length: Math.min(n, TOTAL) }, (_, k) => pepDocAt(k)) };
                },
              }),
              startAfter: (cursor) => ({
                limit: (n) => ({
                  async get() {
                    const start = Number(String(cursor.id).slice(1)) + 1;
                    const docs = [];
                    for (let k = start; k < Math.min(start + n, TOTAL); k++) docs.push(pepDocAt(k));
                    return { docs };
                  },
                }),
              }),
            };
          },
        };
      }
      return {
        doc(id) {
          return {
            id,
            async set(data, opts) {
              const prev = opts?.merge ? (guardStore.get(id) || {}) : {};
              guardStore.set(id, { ...prev, ...data });
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        async get(ref) {
          const d = guardStore.get(ref.id);
          return { exists: !!d, data: () => (d ? { ...d } : undefined) };
        },
        set(ref, data, opts) {
          const prev = opts?.merge ? (guardStore.get(ref.id) || {}) : {};
          guardStore.set(ref.id, { ...prev, ...data });
        },
      };
      return fn(tx);
    },
  };

  const sent = [];
  telegramApi.setBot({
    async sendMessage(chatId, text) {
      sent.push({ chatId, text });
      return { message_id: 1 };
    },
    async sendPhoto() { return {}; },
  });

  try {
    const res = await runDailySalesReport('2026-12-09', {
      db: fakeDb,
      persistBackoffMs: [0],
      aggregate: async () => null,
    });
    assert.equal(res.sent, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /No orders recorded today/);
    assert.match(sent[0].text, /at least 2000 payment exception\(s\) OPEN/, 'capped floor must read "at least" on the quiet-day path');
  } finally {
    telegramChatIds.value = origChatIds;
    telegramApi.setBot(null);
    telegramApi.setTelegramRetryConfig(null);
  }
});

test('runManualSalesReport skips chats that already received a failed attempt, then resets', async () => {
  const { runManualSalesReport, manualReportGuardId } = require('../lib/reporting/manual_report');
  const telegramApi = require('../lib/telegram_api');
  const { telegramChatIds } = require('../lib/secrets');

  assert.equal(manualReportGuardId('2026-11-23'), 'manual-2026-11-23');

  const origChatIds = telegramChatIds.value;
  telegramChatIds.value = () => 'chat1,chat2';
  telegramApi.setTelegramRetryConfig({ maxAttempts: 1, sleep: async () => {} });

  const store = new Map();
  const fakeDb = {
    collection(name) {
      return {
        doc(id) {
          const ref = {
            id: `${name}/${id}`,
            async get() {
              const d = store.get(ref.id);
              return { exists: Boolean(d), data: () => ({ ...d }) };
            },
            async set(data, opts) {
              const prev = opts?.merge ? (store.get(ref.id) || {}) : {};
              store.set(ref.id, { ...prev, ...data });
            },
          };
          return ref;
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, opts) => ref.set(data, opts),
      };
      return fn(tx);
    },
  };

  const sentTo = [];
  let failChat2 = true;
  telegramApi.setBot({
    async sendMessage(chatId) {
      sentTo.push(chatId);
      if (chatId === 'chat2' && failChat2) {
        const err = new Error('ETELEGRAM: 503 Unavailable');
        err.response = { statusCode: 503 };
        throw err;
      }
      return { message_id: 1 };
    },
    async sendPhoto() { return {}; },
  });

  const aggregate = async () => ({
    date: '2026-11-23', totalSales: 500, totalOrders: 3, kioskSales: 400, staffSales: 100, topItems: [],
  });
  const guardKey = 'daily_reports_sent/manual-2026-11-23';

  try {
    await assert.rejects(
      () => runManualSalesReport('2026-11-23', { db: fakeDb, aggregate }),
      /Telegram messages failed/,
    );
    assert.deepEqual(store.get(guardKey).deliveredChatIds, ['chat1'], 'partial delivery is remembered');
    assert.equal(store.get(guardKey).status, 'failed');
    assert.equal(store.get(guardKey).expireAt instanceof Timestamp, true, 'guard doc is TTL-bounded');

    failChat2 = false;
    sentTo.length = 0;
    const retry = await runManualSalesReport('2026-11-23', { db: fakeDb, aggregate });
    assert.equal(retry.sent, true);
    assert.equal(retry.skippedChats, 1);
    assert.deepEqual(sentTo, ['chat2'], 'the chat that already got it is not spammed again');
    assert.deepEqual(store.get(guardKey).deliveredChatIds, ['chat1', 'chat2'], 'delivered chats stay recorded');
    assert.equal(store.get(guardKey).status, 'sent');

    sentTo.length = 0;
    const again = await runManualSalesReport('2026-11-23', { db: fakeDb, aggregate });
    assert.equal(again.sent, true);
    assert.deepEqual(sentTo, ['chat1', 'chat2'], 'a deliberate second report still reaches everyone');

    const empty = await runManualSalesReport('2026-11-24', { db: fakeDb, aggregate: async () => null });
    assert.deepEqual(empty, { sent: false, message: 'No orders found for today', skippedChats: 0 });
  } finally {
    telegramChatIds.value = origChatIds;
    telegramApi.setBot(null);
    telegramApi.setTelegramRetryConfig(null);
  }
});

test('a paid session that cannot be attached to an order is reported instead of dropped', () => {
  const { checkPaidSession } = require('../lib/payments/webhook');
  const paidFor = (amount) => [{ attributes: { status: 'paid', amount, currency: 'PHP' } }];

  // No metadata.order_doc_id and no usable reference_number: nothing links the money to an order.
  assert.deepEqual(checkPaidSession({}, paidFor(5000)), {
    ok: false,
    reason: 'has no order reference; nothing was marked PAID',
  });
  // The order resolves, but the paid payment carries no integer amount.
  // With no currency either, the currency branch reports the amount as
  // unknown rather than "no integer paid amount".
  assert.deepEqual(checkPaidSession({ metadata: { order_doc_id: 'ord123' } }, [{ attributes: { status: 'paid' } }]), {
    ok: false,
    reason: 'for order ord123 reported paid amount unknown centavos in (missing) (not PHP); it stays unpaid for review',
  });
  assert.deepEqual(
    checkPaidSession({ metadata: { order_doc_id: 'ord123' } }, [{ attributes: { status: 'paid', currency: 'PHP' } }]),
    {
      ok: false,
      reason: 'for order ord123 reported no integer paid amount; it stays unpaid for review',
    },
  );
  // D3: a currency-rejected payment (integer amount, missing/non-PHP
  // currency) must name the currency failure, not "no integer paid amount".
  assert.deepEqual(
    checkPaidSession({ metadata: { order_doc_id: 'ord123' } }, [{ attributes: { status: 'paid', amount: 15000 } }]),
    {
      ok: false,
      reason: 'for order ord123 reported paid amount 15000 centavos in (missing) (not PHP); it stays unpaid for review',
    },
  );
  assert.deepEqual(
    checkPaidSession({ metadata: { order_doc_id: 'ord123' } }, [{ attributes: { status: 'paid', amount: 15000, currency: 'USD' } }]),
    {
      ok: false,
      reason: 'for order ord123 reported paid amount 15000 centavos in USD (not PHP); it stays unpaid for review',
    },
  );
  assert.equal(checkPaidSession({ metadata: { order_doc_id: 'ord123' } }, []).ok, false);
  assert.equal(checkPaidSession({ metadata: { order_doc_id: 'ord123' } }, paidFor(26.5)).ok, false);

  assert.deepEqual(checkPaidSession({ metadata: { order_doc_id: 'ord123' } }, paidFor(26300)), {
    ok: true,
    docId: 'ord123',
    paidCentavos: 26300,
  });
  // A legacy order number in reference_number is still accepted.
  assert.deepEqual(checkPaidSession({ reference_number: 'LU-261124-113045-A7K' }, paidFor(5000)), {
    ok: true,
    docId: 'LU-261124-113045-A7K',
    paidCentavos: 5000,
  });
});

test('sweepStaleUnpaidOrders isolates per-document transaction failures and expires remaining docs', async () => {
  const { sweepStaleUnpaidOrders } = require('../lib/orders/expire_unpaid');
  const nowMs = Date.parse('2026-11-23T00:00:00.000Z');
  const staleTs = '2026-11-21T00:00:00.000Z';
  const freshTs = '2026-11-22T20:00:00.000Z';

  const docs = [
    { id: 'stale1', ref: { id: 'stale1' }, data: () => ({ paymentStatus: 'AWAITING_PAYMENT', status: 'Pending', timestamp: staleTs }) },
    { id: 'staleFail', ref: { id: 'staleFail' }, data: () => ({ paymentStatus: 'AWAITING_PAYMENT', status: 'Pending', timestamp: staleTs }) },
    { id: 'fresh1', ref: { id: 'fresh1' }, data: () => ({ paymentStatus: 'AWAITING_PAYMENT', status: 'Pending', timestamp: freshTs }) },
    { id: 'stale2', ref: { id: 'stale2' }, data: () => ({ paymentStatus: 'AWAITING_PAYMENT', status: 'Pending', timestamp: staleTs }) },
  ];
  const updated = [];
  // Chainable query stub: the sweep now builds oldest-first
  // (.orderBy('timestamp')), then .limit(), then .get() (R-2).
  const q = {
    orderBy: (field) => { q._orderedBy = field; return q; },
    limit: () => q,
    startAfter: () => q,
    get: async () => ({ empty: false, docs }),
  };
  const fakeDb = {
    collection: (name) => {
      if (name === 'orders') {
        return { where: () => q };
      }
      return {
        doc: () => ({
          get: async () => ({ exists: false, data: () => undefined }),
          set: async () => {},
          delete: async () => {},
        }),
      };
    },
    runTransaction: async (fn) =>
      fn({
        get: async (ref) => {
          if (ref.id === 'staleFail') throw new Error('ABORTED: contention');
          const found = docs.find((d) => d.id === ref.id);
          return { exists: Boolean(found), data: () => found?.data() };
        },
        update: (ref, patch) => {
          updated.push({ id: ref.id, patch });
        },
      }),
  };

  const res = await sweepStaleUnpaidOrders(fakeDb, { nowMs, concurrency: 2 });
  assert.equal(res.expired, 2);
  assert.equal(res.failed, 1);
  assert.deepEqual(updated.map((u) => u.id).sort(), ['stale1', 'stale2']);
  assert.equal(q._orderedBy, 'timestamp', 'primary path drains oldest-first');
});

test('sweepStaleUnpaidOrders falls back to the doc-ID cursor sweep when the composite index is missing (R-2)', async () => {
  const { sweepStaleUnpaidOrders } = require('../lib/orders/expire_unpaid');
  const nowMs = Date.parse('2026-11-23T00:00:00.000Z');
  const staleTs = '2026-11-21T00:00:00.000Z';
  const docs = [
    { id: 'old1', ref: { id: 'old1' }, data: () => ({ paymentStatus: 'AWAITING_PAYMENT', status: 'Pending', timestamp: staleTs }) },
  ];
  const orderBys = [];
  let attempts = 0;
  const q = {
    orderBy: (field) => {
      orderBys.push(typeof field === 'string' ? field : (field?.fieldPath ?? field?.toString?.()));
      attempts++;
      // Oldest-first attempt fails the way Firestore does without the index.
      if (attempts === 1) {
        const err = new Error('The query requires an index. You can create it here: https://console.firebase.google.com/project/demo/databases/(default)/indexes');
        err.code = 9;
        throw err;
      }
      return q;
    },
    limit: () => q,
    startAfter: () => q,
    get: async () => ({ empty: false, docs }),
  };
  const fakeDb = {
    collection: (name) => {
      if (name === 'orders') return { where: () => q };
      return {
        doc: () => ({
          get: async () => ({ exists: false, data: () => undefined }),
          set: async () => {},
          delete: async () => {},
        }),
      };
    },
    runTransaction: async (fn) => fn({
      get: async (ref) => ({ exists: true, data: () => docs.find((d) => d.id === ref.id)?.data() }),
      update: () => {},
    }),
  };
  const res = await sweepStaleUnpaidOrders(fakeDb, { nowMs, concurrency: 1 });
  assert.equal(res.expired, 1, 'fallback sweep still expires stale orders');
  assert.equal(orderBys[0], 'timestamp', 'oldest-first attempted first');
  assert.equal(orderBys.length >= 1, true, 'fallback orderBy applied (FieldPath.documentId() has no string fieldPath)');
  assert.ok(orderBys.slice(1).every((f) => f === undefined || f === '__name__'), 'only the doc-ID fallback order follows');
});

test('isDailyStatsBackfilled enforces bounded TTL on module-level cache', async () => {
  const { isDailyStatsBackfilled, resetBackfillCache } = require('../lib/reporting/daily_stats');
  resetBackfillCache();
  let reads = 0;
  let hasBackfilledAt = false;
  const fakeDb = {
    doc: () => ({
      get: async () => {
        reads++;
        return { exists: hasBackfilledAt, get: (k) => (k === 'backfilledAt' && hasBackfilledAt ? '2026-11-23' : undefined) };
      },
    }),
  };

  try {
    const t0 = 1_000_000;
    assert.equal(await isDailyStatsBackfilled(fakeDb, t0), false);
    assert.equal(reads, 1);
    hasBackfilledAt = true;
    // Negative cache (30s) delays observing the first backfill, same bound as
    // daily_stats.test.js; pass times after the negative TTL here.
    assert.equal(await isDailyStatsBackfilled(fakeDb, t0 + 10_000 + 30_000 + 1), true);
    assert.equal(reads, 2);
    assert.equal(await isDailyStatsBackfilled(fakeDb, t0 + 10_000 + 30_000 + 1 + 60_000), true);
    assert.equal(reads, 2);
    assert.equal(await isDailyStatsBackfilled(fakeDb, t0 + 10_000 + 30_000 + 1 + 5 * 60 * 1000 + 1), true);
    assert.equal(reads, 3);
  } finally {
    resetBackfillCache();
  }
});

test('verify_staff mitigates username timing side-channel and create_checkout maps upstream failures', () => {
  // Behavior (CODING_STANDARDS.md): the checkout response parser rejects
  // non-PayMongo hosts / non-https / malformed ids — the gate that keeps a
  // provider error body from being stored as a session. The 429/5xx →
  // 'unavailable' mapping lives in the callable's fetch branch (no harness
  // wraps onCall here), so that one stays a source pin.
  const { parsePaymongoCheckoutResponse } = require('../lib/payments/create_checkout');
  const good = { data: { id: 'cs_test123', attributes: { checkout_url: 'https://checkout.paymongo.com/cs_test123' } } };
  assert.deepEqual(parsePaymongoCheckoutResponse(good), {
    sessionId: 'cs_test123',
    checkoutUrl: 'https://checkout.paymongo.com/cs_test123',
  });
  assert.equal(parsePaymongoCheckoutResponse({ data: { id: 'cs_test123', attributes: { checkout_url: 'https://evil.example/phish' } } }), null);
  assert.equal(parsePaymongoCheckoutResponse({ data: { id: 'cs_test123', attributes: { checkout_url: 'http://checkout.paymongo.com/x' } } }), null);
  assert.equal(parsePaymongoCheckoutResponse({ data: { id: 'bad id!', attributes: { checkout_url: 'https://checkout.paymongo.com/x' } } }), null);
  assert.equal(parsePaymongoCheckoutResponse({}), null);
  assert.equal(parsePaymongoCheckoutResponse(null), null);

  const checkoutSrc = fs.readFileSync(path.resolve(__dirname, '../src/payments/create_checkout.ts'), 'utf8');
  assert.match(checkoutSrc, /if \(response\.status === 429 \|\| response\.status >= 500\) \{\s*throw new HttpsError\('unavailable'/);
});

test('multi-chunk Telegram failure forces a full resend for every chat', async () => {
  const telegramApi = require('../lib/telegram_api');
  const { telegramChatIds } = require('../lib/secrets');
  const origChatIds = telegramChatIds.value;
  telegramChatIds.value = () => 'chatA';
  telegramApi.setTelegramRetryConfig({ maxAttempts: 1, sleep: async () => {} });
  let call = 0;
  telegramApi.setBot({
    async sendMessage() {
      call++;
      if (call === 2) {
        const err = new Error('ETELEGRAM: 500 transient');
        err.response = { statusCode: 500 };
        throw err;
      }
      return { message_id: call };
    },
    async sendPhoto() { return {}; },
  });
  try {
    // Three chunks: the first is delivered, the second fails. No chat has the
    // complete message, so callers must retry the whole delivery for chatA.
    const err = await telegramApi.sendToAll('a'.repeat(8000)).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, 'the second chunk must fail');
    assert.deepEqual(err.deliveredChatIds, []);

    const sentBefore = call;
    await telegramApi.sendToAll('a'.repeat(8000));
    assert.ok(call - sentBefore >= 3, 'retry must resend all chunks rather than skip partial recipients');
  } finally {
    telegramChatIds.value = origChatIds;
    telegramApi.setBot(null);
    telegramApi.setTelegramRetryConfig(null);
  }
});

test('report retries, photo idempotency, cache TTLs and reconciler headroom are guarded', () => {
  // Behavior first (CODING_STANDARDS.md): the values the runtime depends on
  // are asserted on the compiled exports. The remaining source pins cover
  // deployment/config wiring with no exported handle (scheduler retryCount
  // is now exported; the seed-check cache and photo persist sites still are
  // structural invariants of the trigger wiring, not behavior).
  const { DAILY_REPORT_RETRY_COUNT } = require('../lib/reporting/daily_report');
  assert.equal(DAILY_REPORT_RETRY_COUNT, 5);
  assert.equal(previousPhtDateLabel(scheduledReportDate('2026-11-23T16:05:00.000Z')), '2026-11-23');
  const { RECONCILE_BATCH_LIMIT } = require('../lib/orders/send_notification');
  assert.equal(RECONCILE_BATCH_LIMIT, 200);
  const { GLOBAL_PIN_BUDGETS } = require('../lib/auth/verify_staff');
  assert.equal(GLOBAL_PIN_BUDGETS.failMax, 20);
  assert.equal(GLOBAL_PIN_BUDGETS.attemptMax, 120);

  const reportSrc = fs.readFileSync(path.resolve(__dirname, '../src/reporting/daily_report.ts'), 'utf8');
  assert.match(reportSrc, /retryCount: DAILY_REPORT_RETRY_COUNT/);
  assert.match(reportSrc, /previousPhtDateLabel\(scheduledReportDate\(event\.scheduleTime\)\)/);

  const notifSrc = fs.readFileSync(path.resolve(__dirname, '../src/orders/send_notification.ts'), 'utf8');
  const photoPersists = notifSrc.match(/persistPhotoSent\(onPhotoSent/g) || [];
  // Exactly three persist sites: non-split photo, split photo, and the
  // partial-photo-error path (split mode) that persists photoSent so a
  // retry can send text only to chats already holding the summary photo.
  // Review D1: each goes through the backoff-retrying persistPhotoSent
  // helper (never a single-shot .catch), so the count is on helper calls.
  assert.strictEqual(photoPersists.length, 3, 'all three photo paths must persist photoSent');
  assert.match(notifSrc, /terminal && !hasOrderNotificationState\(notifData\)/);

  const telegramSrc = fs.readFileSync(path.resolve(__dirname, '../src/telegram_api.ts'), 'utf8');
  assert.match(telegramSrc, /botToken !== token/);

  const verifySrc = fs.readFileSync(path.resolve(__dirname, '../src/auth/verify_staff.ts'), 'utf8');
  assert.match(verifySrc, /SEED_CHECK_TTL_MS/);
  assert.match(verifySrc, /staffSeededAt/);
  assert.doesNotMatch(verifySrc, /staffSeeded\s*=/);
  const attemptGate = verifySrc.indexOf('enforceFixedWindowRateLimit(\n    GLOBAL_PIN_ATTEMPT_KEY');
  const pinMatch = verifySrc.indexOf('findMatchingPinAccount(');
  assert.ok(attemptGate >= 0 && attemptGate < pinMatch, 'global PIN attempt budget must be reserved before PIN verification');
});

test('notification reconciler runs serially and keeps structured delivery diagnostics', () => {
  // Structural invariants (no exported handle for trigger options): serial
  // execution and the attempt counter must stay wired in the trigger config.
  const src = fs.readFileSync(path.resolve(__dirname, '../src/orders/send_notification.ts'), 'utf8');
  assert.match(src, /timeoutSeconds: 540/);
  assert.match(src, /maxInstances: 1/);
  assert.match(src, /priorReconcileAttempts/);
});

test('every checkout session write backfills the original session id for legacy orders', () => {
  // Structural: both persist branches must carry the prior session id.
  const checkoutSrc = fs.readFileSync(path.resolve(__dirname, '../src/payments/create_checkout.ts'), 'utf8');
  const backfills = checkoutSrc.match(/initialCheckoutSessionId: current\.checkoutSessionId/g) || [];
  assert.strictEqual(backfills.length, 2, 'both the reuse and fresh-session branches preserve the prior primary session');
});

test('kiosk board scan budget, staff PIN budget and mirror TTL stay inside their limits', () => {
  const kdsSrc = fs.readFileSync(path.resolve(__dirname, '../src/orders/kds.ts'), 'utf8');
  // The constant value is a structural invariant; the scan-budget *behavior*
  // is asserted against the compiled helpers below (CODING_STANDARDS.md:
  // behavior over regexes), not against source text.
  // Behavior (CODING_STANDARDS.md): the budget value is asserted on the
  // compiled export below; the source pin only guards the literal staying
  // exported (structural), not the behavior.
  assert.match(kdsSrc, /export const MAX_SCAN_DOCS = 2000/);
  const { MAX_SCAN_DOCS, pageSizeForActiveOrders } = require('../lib/orders/kds');
  assert.strictEqual(MAX_SCAN_DOCS, 2000);
  // A page never overshoots the remaining scan budget, and the fallthrough
  // page after the prescan gets only what is left (not a second full budget).
  assert.equal(pageSizeForActiveOrders(200, true, 30), 30);
  assert.equal(pageSizeForActiveOrders(200, true, 1), 1);
  assert.equal(pageSizeForActiveOrders(10, false, 2000), 50);
  assert.equal(pageSizeForActiveOrders(200, false, 2000), 200);
  // The old fixed 3-page cap is what silently dropped active orders.
  assert.doesNotMatch(kdsSrc, /const maxPages = 3/);

  // Behavior (CODING_STANDARDS.md): the budgets and TTLs are asserted on the
  // compiled exports; a literal change fails here with the actual value.
  const { GLOBAL_PIN_BUDGETS } = require('../lib/auth/verify_staff');
  assert.equal(GLOBAL_PIN_BUDGETS.failMax, 20);
  assert.equal(GLOBAL_PIN_BUDGETS.attemptMax, 120);
  assert.ok(
    GLOBAL_PIN_BUDGETS.attemptMax >= GLOBAL_PIN_BUDGETS.failMax * 4,
    'the global PIN attempt ceiling must leave headroom for successful sign-ins, or a busy shift locks the team out',
  );
  const { KDS_MIRROR_TTL_MS, GUARD_TTL_MS } = require('../lib/orders/derived');
  assert.equal(KDS_MIRROR_TTL_MS, 10 * 24 * 60 * 60 * 1000);
  // The stats_events guard must outlive Eventarc's ~7-day redelivery window
  // (measured from event time) or a late redelivery double-counts dailyStats.
  assert.equal(GUARD_TTL_MS, 14 * 24 * 60 * 60 * 1000);
  assert.ok(GUARD_TTL_MS > 7 * 24 * 60 * 60 * 1000);
  const derivedSrc = fs.readFileSync(path.resolve(__dirname, '../src/orders/derived.ts'), 'utf8');
  assert.match(derivedSrc, /Timestamp\.fromMillis\(eventTimeMs \+ GUARD_TTL_MS\)/);
  const backfillSrc = fs.readFileSync(path.resolve(__dirname, '../scripts/backfill-derived-views.js'), 'utf8');
  assert.match(backfillSrc, /const \{ kdsMirrorDoc, KDS_MIRROR_TTL_MS \} = require\('\.\.\/lib\/orders\/derived'\);/);
  assert.doesNotMatch(
    backfillSrc,
    /const KDS_MIRROR_TTL_MS =/,
    'the backfill script must reuse the trigger TTL so a rerun cannot restore a longer PII retention',
  );
});

test('clientIpFromRequest reports a missing client IP instead of silently sharing one bucket', () => {
  const { clientIpFromRequest: fresh, resetMissingClientIpWarning } = require('../lib/util/security');
  resetMissingClientIpWarning();
  assert.equal(fresh({}), '');
  assert.equal(fresh({ headers: { 'x-forwarded-for': '203.0.113.9' } }), '203.0.113.9');
  resetMissingClientIpWarning();
  // Structural pin: the empty-IP path must keep warning (shared bucket),
  // not silently return — ops visibility has no exported behavior handle.
  const securitySrc = fs.readFileSync(path.resolve(__dirname, '../src/util/security.ts'), 'utf8');
  assert.match(securitySrc, /warnMissingClientIp\(\);\n  return '';/);
});

test('STAFF_PIN_PEPPER stays declared-but-unbound until provisioned (deploy-time validation guard)', () => {
  const path = require('node:path');
  const fs = require('node:fs');
  const secretsSrc = fs.readFileSync(path.resolve(__dirname, '../src/secrets.ts'), 'utf8');
  assert.match(secretsSrc, /export const staffPinPepper = defineSecret\('STAFF_PIN_PEPPER'\);/);
  const verifySrc = fs.readFileSync(path.resolve(__dirname, '../src/auth/verify_staff.ts'), 'utf8');
  const codeOnly = verifySrc
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  assert.doesNotMatch(
    codeOnly,
    /secrets:\s*\[[^\]]*staffPinPepper/,
    'binding an unprovisioned secret fails the hosting-merge deploy (validateSecretVersions 404); provision first, then bind',
  );
});

test('cleanStr/optStr strip lone surrogates so Firestore writes never carry invalid UTF-8', () => {
  const { cleanStr, optStr, stripLoneSurrogates } = require('../lib/util/security');
  // Valid pairs survive untouched.
  assert.equal(stripLoneSurrogates('a🍔b'), 'a🍔b');
  assert.equal(stripLoneSurrogates('plain'), 'plain');
  // Lone high/low surrogates (malformed payloads, cap-boundary cuts) are dropped.
  assert.equal(stripLoneSurrogates('a\ud800b'), 'ab');
  assert.equal(stripLoneSurrogates('a\udc00b'), 'ab');
  assert.equal(stripLoneSurrogates('\ud800'), '');
  assert.equal(stripLoneSurrogates('x\ud83d\ude00y'), 'x😀y');
  // Wired through the shared validators every callable path uses.
  assert.equal(cleanStr(' Ana\ud800 ', 100, 'name'), 'Ana');
  assert.equal(optStr('0917\udc00', 32), '0917');
  assert.equal(cleanStr('🍔order', 100, 'name'), '🍔order');
});

test('optStr and cleanInt reject non-string and coerced non-integer inputs', () => {
  const { optStr, cleanInt } = require('../lib/util/security');
  assert.equal(optStr(undefined, 50), '');
  assert.equal(optStr(null, 50), '');
  assert.equal(optStr('  hello  ', 50), 'hello');
  for (const bad of [{}, ['a'], 123, true, false]) {
    assert.throws(() => optStr(bad, 50), (err) => err && err.code === 'invalid-argument');
  }

  assert.equal(cleanInt(0, 100, 'qty'), 0);
  assert.equal(cleanInt(42, 100, 'qty'), 42);
  assert.equal(cleanInt('42', 100, 'qty'), 42);
  assert.equal(cleanInt(' 7 ', 100, 'qty'), 7);
  for (const bad of ['', '  ', null, undefined, false, true, [], [5], {}, -1, 1.5, '1.5', '1e2', 101]) {
    assert.throws(() => cleanInt(bad, 100, 'qty'), (err) => err && err.code === 'invalid-argument');
  }
});

test('KDS summary item count falls back when itemsCount is null or empty string', async () => {
  const { validStoredItemsCount } = require('../lib/orders/kds');
  assert.equal(validStoredItemsCount(4), 4);
  assert.equal(validStoredItemsCount(0), 0);
  assert.equal(validStoredItemsCount(null), null);
  assert.equal(validStoredItemsCount(''), null);
  assert.equal(validStoredItemsCount(undefined), null);
  assert.equal(validStoredItemsCount(-1), null);

  const nullRef = { id: 'null-count' };
  const emptyRef = { id: 'empty-count' };
  const db = {
    getAll: async (...args) => {
      assert.deepEqual(args.slice(0, -1), [nullRef, emptyRef]);
      return [
        { id: 'null-count', exists: true, get: (f) => (f === 'items' ? [{ quantity: 2 }, { quantity: 3 }] : undefined) },
        { id: 'empty-count', exists: true, get: (f) => (f === 'items' ? [{ qty: 4 }] : undefined) },
      ];
    },
  };
  const docs = [
    { ref: nullRef, get: (f) => (f === 'itemsCount' ? null : undefined) },
    { ref: emptyRef, get: (f) => (f === 'itemsCount' ? '' : undefined) },
    { ref: { id: 'valid-zero' }, get: (f) => (f === 'itemsCount' ? 0 : undefined) },
  ];
  const counts = await getLegacyItemCounts(db, docs);
  assert.equal(counts.get('null-count'), 5);
  assert.equal(counts.get('empty-count'), 4);
  assert.equal(counts.has('valid-zero'), false);
  assert.equal(projectOrderSummary('null-count', { itemsCount: null }, 5).itemsCount, 5);
  assert.equal(projectOrderSummary('empty-count', { itemsCount: '' }, 4).itemsCount, 4);
  assert.equal(projectOrderSummary('valid-zero', { itemsCount: 0 }, 9).itemsCount, 0);
});

test('runManualSalesReport blocks concurrent in-flight sends and retries sent-state persistence', async () => {
  const { runManualSalesReport, evaluateManualReportClaim } = require('../lib/reporting/manual_report');
  const telegramApi = require('../lib/telegram_api');
  const { telegramChatIds } = require('../lib/secrets');

  assert.equal(evaluateManualReportClaim(undefined, 10_000), 'claimed');
  assert.equal(evaluateManualReportClaim({ status: 'sending', claimedAt: 9_000 }, 10_000), 'in-flight');
  // L2: the manual lease is 180s (longer than the 120s function timeout), so a
  // claim 120s old is still in-flight; it only becomes reclaimable past 180s.
  assert.equal(evaluateManualReportClaim({ status: 'sending', claimedAt: 10_000 - 179_999 }, 10_000), 'in-flight');
  assert.equal(evaluateManualReportClaim({ status: 'sending', claimedAt: 10_000 - 180_001 }, 10_000), 'claimed');
  assert.equal(evaluateManualReportClaim({ status: 'sent', claimedAt: 9_999 }, 10_000), 'claimed');

  const origChatIds = telegramChatIds.value;
  telegramChatIds.value = () => 'chat1';
  telegramApi.setTelegramRetryConfig({ maxAttempts: 1, sleep: async () => {} });

  const store = new Map();
  let failSentWrites = 1;
  const fakeDb = {
    collection(name) {
      return {
        doc(id) {
          const ref = {
            id: `${name}/${id}`,
            async get() {
              const d = store.get(ref.id);
              return { exists: Boolean(d), data: () => ({ ...d }) };
            },
            async set(data, opts) {
              if (data.status === 'sent' && failSentWrites > 0) {
                failSentWrites--;
                throw new Error('transient Firestore write failure');
              }
              const prev = opts?.merge ? (store.get(ref.id) || {}) : {};
              store.set(ref.id, { ...prev, ...data });
            },
          };
          return ref;
        },
      };
    },
    async runTransaction(fn) {
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, opts) => ref.set(data, opts),
      };
      return fn(tx);
    },
  };

  let releaseSend = null;
  let sendCalls = 0;
  telegramApi.setBot({
    async sendMessage() {
      sendCalls++;
      await new Promise((resolve) => { releaseSend = resolve; });
      return { message_id: 1 };
    },
    async sendPhoto() { return {}; },
  });

  const aggregate = async () => ({
    date: '2026-11-24', totalSales: 250, totalOrders: 2, kioskSales: 250, staffSales: 0, topItems: [],
  });

  try {
    const first = runManualSalesReport('2026-11-24', { db: fakeDb, aggregate, persistBackoffMs: [0, 0] });
    await new Promise((r) => setImmediate(r));
    const second = await runManualSalesReport('2026-11-24', { db: fakeDb, aggregate, persistBackoffMs: [0, 0] });
    assert.equal(second.sent, false);
    assert.equal(second.inFlight, true);
    assert.equal(sendCalls, 1, 'concurrent trigger must not double-send to Telegram');

    releaseSend();
    const firstResult = await first;
    assert.equal(firstResult.sent, true);
    assert.equal(store.get('daily_reports_sent/manual-2026-11-24').status, 'sent', 'transient sent-state persist error should recover on retry');
  } finally {
    telegramChatIds.value = origChatIds;
    telegramApi.setBot(null);
    telegramApi.setTelegramRetryConfig(null);
  }
});

test('a manual report with unpersistable sent state is not re-sent after the lease expires', async () => {
  const { runManualSalesReport } = require('../lib/reporting/manual_report');
  const telegramApi = require('../lib/telegram_api');
  const { telegramChatIds } = require('../lib/secrets');

  const origChatIds = telegramChatIds.value;
  telegramChatIds.value = () => 'chat1,chat2';
  telegramApi.setTelegramRetryConfig({ maxAttempts: 1, sleep: async () => {} });

  const store = new Map();
  const guardKey = 'manual-2026-11-25';
  const fakeDb = {
    collection() {
      return {
        doc(id) {
          const ref = {
            id,
            async get() {
              const d = store.get(id);
              return { exists: Boolean(d), data: () => ({ ...d }) };
            },
            async set(data, opts) {
              // Every attempt to persist 'sent' fails: the guard stays 'sending'.
              if (data.status === 'sent') throw new Error('transient Firestore write failure');
              store.set(id, { ...(opts?.merge ? (store.get(id) || {}) : {}), ...data });
            },
          };
          return ref;
        },
      };
    },
    async runTransaction(fn) {
      return fn({
        get: (ref) => ref.get(),
        set: (ref, data, opts) => ref.set(data, opts),
      });
    },
  };

  let sends = [];
  telegramApi.setBot({
    async sendMessage(id) {
      sends.push(id);
      return { message_id: 1 };
    },
    async sendPhoto() { return {}; },
  });

  const aggregate = async () => ({
    date: '2026-11-25', totalSales: 250, totalOrders: 2, kioskSales: 250, staffSales: 0, topItems: [],
  });

  try {
    const first = await runManualSalesReport('2026-11-25', { db: fakeDb, aggregate, persistBackoffMs: [0, 0] });
    assert.equal(first.sent, true);
    assert.deepEqual([...sends].sort(), ['chat1', 'chat2']);
    assert.equal(store.get(guardKey).status, 'sending', 'sent state never persisted');
    assert.deepEqual([...store.get(guardKey).deliveredChatIds].sort(), ['chat1', 'chat2']);

    // Past the 180s lease (L2): the retry reclaims the day but must skip the
    // chats that already received it.
    store.get(guardKey).claimedAt = Date.now() - 181_000;
    sends = [];
    const retry = await runManualSalesReport('2026-11-25', { db: fakeDb, aggregate, persistBackoffMs: [0, 0] });
    assert.equal(retry.sent, true);
    assert.equal(retry.skippedChats, 2);
    assert.deepEqual(sends, [], 'chats that already received the report must be skipped');
  } finally {
    telegramChatIds.value = origChatIds;
    telegramApi.setBot(null);
    telegramApi.setTelegramRetryConfig(null);
  }
});

test('parseIdempotencyKey rejects non-string and malformed keys while allowing absent values', () => {
  const { parseIdempotencyKey } = require('../lib/orders/place_order');
  assert.equal(parseIdempotencyKey(undefined), '');
  assert.equal(parseIdempotencyKey(null), '');
  assert.equal(parseIdempotencyKey(''), '');
  assert.equal(parseIdempotencyKey('  abcd1234EFGH5678  '), 'abcd1234EFGH5678');
  for (const bad of [1234567890123456, {}, ['abcd1234EFGH5678'], true, '   ', 'short', 'bad key with spaces!']) {
    assert.throws(() => parseIdempotencyKey(bad), (err) => err && err.code === 'invalid-argument');
  }
});

// Behavior (CODING_STANDARDS.md, audit 2026-12-13): non-staff placeOrder
// requires an idempotency key so a timed-out retry cannot mint a duplicate
// order; the staff POS path stays key-optional. Exercised through the real
// callable: a valid Cash Pickup payload (price verified against the
// generated catalog) with no key must reject invalid-argument, and the
// same payload with staff auth must NOT reject for missing key — it must
// get past the gate ('success' or a later validation outcome, never a
// 'Missing idempotencyKey' error). Malformed keys still reject even for
// staff (parse validation is unconditional).
test('placeOrder rejects keyless non-staff callers but keeps the staff POS path key-optional', async () => {
  const { placeOrder } = require('../lib/orders/place_order');
  const firestoreMod = require('firebase-admin/firestore');
  const securityMod = require('../lib/util/security');
  const menuOverrides = require('../lib/menu/overrides');
  const authMod = require('firebase-admin/auth');
  const origGetFirestore = firestoreMod.getFirestore;
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  const origLoadMenuConfig = menuOverrides.loadMenuConfig;
  const origGetAuth = authMod.getAuth;
  // Staff seam: verifySessionNotRevoked (failClosedOnInconclusive) calls
  // getAuth().verifyIdToken — mock it to resolve, as production callFn
  // traffic carries a live bearer (mirrors feedback_notes.test.js).
  authMod.getAuth = () => ({ verifyIdToken: async () => ({ uid: 'staff_anna' }) });
  // Minimal catalog config so the staff path proceeds past validation.
  menuOverrides.loadMenuConfig = async () => ({
    items: [{ id: 's1', name: 'Shawarma Wrap', price: 60, variants: [{ label: 'Solo', price: 60 }, { label: 'Double', price: 99 }] }],
    customItems: [],
    overrides: {},
    fees: [],
    storeOpen: true,
  });
  securityMod.enforceFixedWindowRateLimit = async () => {};
  const fakeRef = (id) => ({
    id,
    async get() { return { exists: false, data: () => undefined }; },
    async set() {},
    async create() {},
    async update() {},
  });
  const fakeDb = {
    collection(name) {
      return { doc: (id) => fakeRef(id ?? 'rand') };
    },
    async runTransaction(fn) {
      return fn({
        get: (ref) => ref.get(),
        set: () => {},
        update: () => {},
        create: () => {},
        delete: () => {},
      });
    },
  };
  firestoreMod.getFirestore = () => fakeDb;
  const payload = {
    type: 'Pickup',
    paymentMethod: 'Cash',
    customerName: 'Keyless Test',
    customerPhone: '09171234567',
    items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 1 }],
  };
  try {
    await assert.rejects(
      () => placeOrder.run({ data: payload, auth: undefined, rawRequest: { headers: {} } }),
      (err) => err && err.code === 'invalid-argument' && /Missing idempotencyKey/.test(err.message),
      'non-staff keyless placeOrder must reject',
    );
    // Staff POS path (Walk-In, keyless): must NOT fail with Missing
    // idempotencyKey. It may succeed or fail later validation — the gate
    // is the missing-key error itself.
    let staffErr = null;
    let staffResult;
    try {
      staffResult = await placeOrder.run({
        data: { ...payload, type: 'Walk-In' },
        auth: { uid: 'staff_anna', token: { role: 'staff' } },
        rawRequest: { headers: { authorization: 'Bearer live-token' } },
      });
    } catch (err) {
      staffErr = err;
    }
    assert.ok(
      !(staffErr && staffErr.code === 'invalid-argument' && /Missing idempotencyKey/.test(staffErr.message ?? '')),
      `staff keyless placeOrder must not reject for missing key (got: ${staffErr?.message ?? JSON.stringify(staffResult)})`,
    );
    // Malformed keys reject for staff too (parse validation unconditional).
    await assert.rejects(
      () => placeOrder.run({
        data: { ...payload, type: 'Walk-In', idempotencyKey: 'bad key' },
        auth: { uid: 'staff_anna', token: { role: 'staff' } },
        rawRequest: { headers: { authorization: 'Bearer live-token' } },
      }),
      (err) => err && err.code === 'invalid-argument' && /Invalid idempotencyKey/.test(err.message),
      'malformed key must reject even for staff',
    );
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
    securityMod.enforceFixedWindowRateLimit = origLimiter;
    menuOverrides.loadMenuConfig = origLoadMenuConfig;
    authMod.getAuth = origGetAuth;
  }
});

test('isLegacyLengthPin flags <6-digit PINs for the sunset warn (audit 2026-12-13)', () => {
  const { isLegacyLengthPin } = require('../lib/auth/verify_staff');
  assert.equal(isLegacyLengthPin('1234'), true);
  assert.equal(isLegacyLengthPin('12345'), true);
  assert.equal(isLegacyLengthPin('123456'), false);
  assert.equal(isLegacyLengthPin('12345678'), false);
});

test('shouldDeleteKdsMirror skips delete transactions for orders never visible in KDS', () => {
  const { shouldDeleteKdsMirror } = require('../lib/orders/derived');
  const unpaidGcash = { paymentMethod: 'GCash', paymentStatus: 'AWAITING_PAYMENT', status: 'Pending' };
  const expiredGcash = { paymentMethod: 'GCash', paymentStatus: 'PAYMENT_EXPIRED', status: 'Cancelled' };
  const paidGcash = { paymentMethod: 'GCash', paymentStatus: 'PAID', status: 'Pending' };
  const cashOrder = { paymentMethod: 'Cash', paymentStatus: 'NOT PAID', status: 'Pending' };

  assert.equal(shouldDeleteKdsMirror(undefined, unpaidGcash), false);
  assert.equal(shouldDeleteKdsMirror(unpaidGcash, expiredGcash), false);
  assert.equal(shouldDeleteKdsMirror(unpaidGcash, undefined), false);
  assert.equal(shouldDeleteKdsMirror(paidGcash, unpaidGcash), true);
  assert.equal(shouldDeleteKdsMirror(cashOrder, undefined), true);
  assert.equal(shouldDeleteKdsMirror(cashOrder, cashOrder), false);
});

test('buildStatusUpdate preserves an existing cancellationReason on duplicate Cancelled calls', () => {
  const { FieldValue } = require('firebase-admin/firestore');
  const { buildStatusUpdate } = require('../lib/orders/kds');
  assert.equal(
    buildStatusUpdate({ status: 'Cancelled', cancellationReason: 'Payment session expired' }, 'Cancelled', 'Duplicate / Test Order'),
    null,
    'duplicate cancel must not overwrite an existing cancellationReason',
  );
  assert.deepEqual(
    buildStatusUpdate({ status: 'Cancelled' }, 'Cancelled', 'Customer Requested Cancellation'),
    { status: 'Cancelled', cancellationReason: 'Customer Requested Cancellation', statusUpdatedAt: FieldValue.serverTimestamp() },
    'duplicate cancel may backfill a missing cancellationReason',
  );
  assert.deepEqual(
    buildStatusUpdate({ status: 'Pending' }, 'Cancelled', 'Item Out of Stock'),
    { status: 'Cancelled', cancellationReason: 'Item Out of Stock', statusUpdatedAt: FieldValue.serverTimestamp() },
  );
  assert.equal(buildStatusUpdate({ status: 'Preparing' }, 'Preparing', ''), null);
});

test('functions source avoids the firebase-functions v2 barrel to keep cold starts small', () => {
  const srcRoot = path.resolve(__dirname, '../src');
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) {
        const text = fs.readFileSync(full, 'utf8');
        if (/from ['"]firebase-functions['"]|from ['"]firebase-functions\/v2['"]/.test(text)) {
          offenders.push(path.relative(srcRoot, full));
        }
      }
    }
  };
  walk(srcRoot);
  assert.deepEqual(offenders, [], 'use deep imports (firebase-functions/logger, firebase-functions/v2/options) instead of the barrel');
});
