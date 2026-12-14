// Manual order fees are priced by hand, so the server has to be the one that
// decides what they add up to and which ones it will accept.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  applyOrderFees,
  feesTotalOf,
  itemsTotalOf,
  normalizeFees,
  normalizeStoredFees,
  orderTotals,
  sameFees,
  MAX_FEE_AMOUNT,
  MAX_FEE_LINES,
} = require('../lib/orders/fees');

const items = [
  { name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 2 },
  { name: 'Milo Craze', variant: 'Float', price: 65, quantity: 1 },
];

function fakeDb(current) {
  const writes = [];
  const sets = [];
  return {
    writes,
    sets,
    async runTransaction(fn) {
      return fn({
        async get() {
          return { exists: current !== undefined, data: () => current };
        },
        update(_ref, patch) {
          writes.push(patch);
        },
        set(ref, doc) {
          sets.push({ ref, doc });
        },
      });
    },
  };
}

const orderRef = { id: 'ord1' };

describe('normalizeFees', () => {
  test('accepts whole-peso fees and collapses whitespace in the label', () => {
    assert.deepEqual(normalizeFees([{ label: '  Lunch   box ', amount: 20 }]), [{ label: 'Lunch box', amount: 20 }]);
  });

  test('strips lone surrogates from fee labels so the write never carries invalid UTF-8 (F8/D3)', () => {
    assert.deepEqual(normalizeFees([{ label: '🍔 lunch\ud800', amount: 20 }]), [{ label: '🍔 lunch', amount: 20 }]);
    assert.deepEqual(normalizeStoredFees([{ label: 'box\udc00', amount: 20 }]), [{ label: 'box', amount: 20 }]);
  });

  test('treats an absent list as no fees', () => {
    assert.deepEqual(normalizeFees(undefined), []);
    assert.deepEqual(normalizeFees(null), []);
    assert.deepEqual(normalizeFees([]), []);
  });

  test('rejects a malformed list instead of silently dropping lines', () => {
    const bad = [
      'not a list',
      [{ label: '', amount: 10 }],
      [{ label: 'Delivery fee', amount: 0 }],
      [{ label: 'Delivery fee', amount: 10.5 }],
      [{ label: 'Delivery fee', amount: MAX_FEE_AMOUNT + 1 }],
      [{ label: 'x'.repeat(41), amount: 10 }],
      Array.from({ length: MAX_FEE_LINES + 1 }, () => ({ label: 'Packaging', amount: 1 })),
      [{ label: 'Packaging', amount: 1 }, { label: 'Packaging', amount: 1 }, { label: 'Packaging', amount: 1 }, { label: 'Packaging', amount: 1 }, { label: 'Packaging', amount: 1 }, { label: 'Packaging', amount: 1 }, { label: 'Packaging', amount: 1 }, { label: 'Packaging', amount: 1 }, { label: 'Packaging', amount: 1 }],
    ];
    for (const raw of bad) {
      assert.throws(() => normalizeFees(raw), (err) => err.code === 'invalid-argument', `expected ${JSON.stringify(raw)} to be rejected`);
    }
  });

  test('caps the fees total even when every line is legal', () => {
    const fees = Array.from({ length: 8 }, () => ({ label: 'Delivery fee', amount: 20_000 }));
    assert.throws(() => normalizeFees(fees), (err) => err.code === 'invalid-argument');
  });
});

describe('totals', () => {
  test('re-prices the stored items and adds the fees on top', () => {
    assert.equal(itemsTotalOf(items), 185);
    assert.equal(feesTotalOf([{ label: 'Delivery fee', amount: 50 }]), 50);
    assert.deepEqual(orderTotals(items, [{ label: 'Lunch box', amount: 20 }]), {
      itemsTotal: 185,
      feesTotal: 20,
      totalAmount: 205,
    });
  });

  test('ignores junk item rows and missing items', () => {
    assert.equal(itemsTotalOf(undefined), 0);
    assert.equal(itemsTotalOf([null, 'x', { price: 'abc', quantity: 2 }]), 0);
    assert.equal(itemsTotalOf([{ price: 10, quantity: 2 }, { price: 5, qty: 3 }]), 35);
  });

  test('counts a legacy line with a missing or zero quantity once, like every other reader', () => {
    // daily_stats/send_notification/kds qtyOf all treat a missing/non-positive
    // stored quantity as 1; updateOrderFees must not reprice such a line to
    // ₱0 while the board, Telegram, and daily revenue still count it once.
    assert.equal(itemsTotalOf([{ price: 10 }]), 10);
    assert.equal(itemsTotalOf([{ price: 10, quantity: 0 }]), 10);
    assert.equal(itemsTotalOf([{ price: 10, quantity: 0, qty: 3 }]), 30);
    assert.equal(itemsTotalOf([{ price: 10, quantity: 'abc' }]), 10);
  });

  test('compares fee lists line by line', () => {
    assert.equal(sameFees([{ label: 'A', amount: 1 }], [{ label: 'A', amount: 1 }]), true);
    assert.equal(sameFees([{ label: 'A', amount: 1 }], [{ label: 'A', amount: 2 }]), false);
    assert.equal(sameFees([{ label: 'A', amount: 1 }], []), false);
  });

  test('reads stored fees back without trusting a hand-edited document', () => {
    assert.deepEqual(
      normalizeStoredFees([{ label: ' Lunch  box ', amount: 20 }, { label: '', amount: 5 }, null, { amount: 3 }]),
      [{ label: 'Lunch box', amount: 20 }],
    );
  });
});

describe('applyOrderFees', () => {
  test('writes the fees and rebuilds the total from the stored items', async () => {
    const db = fakeDb({ status: 'Pending', items, totalAmount: 185 });
    const outcome = await applyOrderFees(db, orderRef, [{ label: 'Delivery fee', amount: 50 }], 'staff_1');
    assert.equal(outcome.changed, true);
    assert.deepEqual(outcome.totals, { itemsTotal: 185, feesTotal: 50, totalAmount: 235 });
    assert.deepEqual(db.writes, [
      {
        fees: [{ label: 'Delivery fee', amount: 50 }],
        feesTotal: 50,
        totalAmount: 235,
        feesUpdatedAt: db.writes[0].feesUpdatedAt,
        feesUpdatedBy: 'staff_1',
      },
    ]);
  });

  test('a duplicate save writes nothing', async () => {
    const db = fakeDb({ status: 'Pending', items, totalAmount: 235, fees: [{ label: 'Delivery fee', amount: 50 }] });
    const outcome = await applyOrderFees(db, orderRef, [{ label: 'Delivery fee', amount: 50 }], 'staff_1');
    assert.equal(outcome.changed, false);
    assert.deepEqual(db.writes, []);
  });

  test('clearing the fees puts the total back to the food', async () => {
    const db = fakeDb({ status: 'Pending', items, totalAmount: 235, fees: [{ label: 'Delivery fee', amount: 50 }] });
    const outcome = await applyOrderFees(db, orderRef, [], 'staff_1');
    assert.equal(outcome.changed, true);
    assert.equal(outcome.totals.totalAmount, 185);
  });

  test('refuses a cancelled order, a completed order, and a missing one', async () => {
    const cancelled = fakeDb({ status: 'Cancelled', items, totalAmount: 185 });
    await assert.rejects(
      applyOrderFees(cancelled, orderRef, [{ label: 'Lunch box', amount: 20 }], 'staff_1'),
      (err) => err.code === 'failed-precondition',
    );
    assert.deepEqual(cancelled.writes, []);

    // M5: a fee edit on a Completed order restates that day's closed totals via
    // onOrderWritten dayDeltas, so the callable must refuse it like Cancelled.
    const completed = fakeDb({ status: 'Completed', items, totalAmount: 185 });
    await assert.rejects(
      applyOrderFees(completed, orderRef, [{ label: 'Lunch box', amount: 20 }], 'staff_1'),
      (err) => err.code === 'failed-precondition' && /completed/i.test(err.message),
    );
    assert.deepEqual(completed.writes, []);

    const missing = fakeDb(undefined);
    await assert.rejects(
      applyOrderFees(missing, orderRef, [{ label: 'Lunch box', amount: 20 }], 'staff_1'),
      (err) => err.code === 'not-found',
    );
  });

  test('mirrors the new total to the kitchen board when the order is visible there', async () => {
    const mirrorRef = { id: 'ord1', path: 'kds_orders/ord1' };
    const db = fakeDb({ status: 'Pending', items, totalAmount: 185, paymentMethod: 'Cash', orderId: 'LU-100' });
    await applyOrderFees(db, orderRef, [{ label: 'Lunch box', amount: 20 }], 'staff_1', mirrorRef);
    assert.equal(db.sets.length, 1);
    assert.equal(db.sets[0].doc.total, 205);
    assert.deepEqual(db.sets[0].doc.fees, [{ label: 'Lunch box', amount: 20 }]);
    assert.equal(db.sets[0].doc.feesTotal, 20);
  });
});
