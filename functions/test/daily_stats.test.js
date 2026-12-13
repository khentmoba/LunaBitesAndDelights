const test = require('node:test');
const assert = require('node:assert');

const {
  contributionOf, dayDeltas, daysFromOrders, emptyDay, applyToDay,
  dayFromDoc, lifetimeReportFromDays, salesAnalyticsFromDay, incrementPayload, statsItemKey,
  fallbackScanCircuitOpen, tripFallbackScanCircuit, scanOrdersForDate,
} = require('../lib/reporting/daily_stats');
const { itemKey, emptyChannel, addToChannel, isCountableOrder } = require('../lib/util');

// The order-scanning loop getLifetimeSalesReport ran before dailyStats
// (copied from git 338b627). The new code must reproduce its output.
function legacyReport(orders, dateRange) {
  const zero = () => ({ revenue: 0, count: 0 });
  let totalRevenue = 0; let totalItemsSold = 0; let orderCount = 0;
  const channel = emptyChannel();
  const kiosk = zero(); const staff = zero(); const cash = zero(); const gcash = zero();
  const itemCounts = {}; const dailyRevenue = {}; const dailyOrders = {};
  const add = (b, amount) => { b.revenue += amount; b.count += 1; };
  for (const data of orders) {
    if (!isCountableOrder(data)) continue;
    orderCount += 1;
    const totalAmount = data.totalAmount || 0;
    const dateLabel = data.dateLabel || 'unknown';
    totalRevenue += totalAmount;
    addToChannel(channel, data.type || 'Pickup', totalAmount);
    add(data.entryType === 'Staff' ? staff : kiosk, totalAmount);
    add(String(data.paymentMethod || 'Cash').toLowerCase() === 'gcash' ? gcash : cash, totalAmount);
    dailyRevenue[dateLabel] = (dailyRevenue[dateLabel] || 0) + totalAmount;
    dailyOrders[dateLabel] = (dailyOrders[dateLabel] || 0) + 1;
    for (const item of data.items || []) {
      const name = item.name || 'Unknown';
      const variant = item.variant || '';
      const qty = item.quantity || 1;
      totalItemsSold += qty;
      const key = itemKey(name, variant);
      if (!itemCounts[key]) itemCounts[key] = { name, variant, quantity: 0, revenue: 0 };
      itemCounts[key].quantity += qty;
      itemCounts[key].revenue += (item.price || 0) * qty;
    }
  }
  const topItems = Object.values(itemCounts).sort((a, b) => b.quantity - a.quantity).slice(0, 20)
    .map((item, index) => ({ rank: index + 1, name: itemKey(item.name, item.variant), quantity: item.quantity, revenue: item.revenue }));
  const dailySeries = Object.entries(dailyRevenue)
    .map(([date, revenue]) => ({ date, revenue, orders: dailyOrders[date] || 0 }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return {
    success: true, dateRange,
    summary: { totalRevenue, orderCount, averageOrderValue: orderCount > 0 ? Math.round(totalRevenue / orderCount) : 0, totalItemsSold },
    breakdown: { channel: { walkIn: channel.walkIn, delivery: channel.delivery, pickup: channel.pickup, others: channel.others }, entryType: { kiosk, staff }, paymentMethod: { cash, gcash } },
    topItems, dailySeries,
  };
}

// Deterministic PRNG so failures reproduce.
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];

const MENU = [
  ['Shawarma Wrap', '', 79], ['Shawarma Wrap', 'Spicy', 79], ['Fries & Nachos Overload', 'Barkada', 150],
  ['Fries & Nachos Overload', 'Buddy', 99], ['Milo Craze', 'Oreo', 65], ['Coke 1.5L/Float', '', 49],
  ['Luna Leche Flan', '', 20], ['Burger B1T1', '', 89],
];

function randomOrder(r) {
  // Distinct quantities per line keep top-20 ranking free of ties, which
  // neither the old nor new report promises to order consistently.
  const items = Array.from({ length: 1 + Math.floor(r() * 3) }, () => {
    const [name, variant, price] = pick(r, MENU);
    return { name, variant, price, quantity: 1 + Math.floor(r() * 4) };
  });
  return {
    items,
    totalAmount: items.reduce((s, i) => s + i.price * i.quantity, 0),
    dateLabel: pick(r, ['2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15']),
    type: pick(r, ['Walk-In', 'Delivery', 'Pickup', undefined]),
    entryType: pick(r, ['Kiosk', 'Staff']),
    paymentMethod: pick(r, ['Cash', 'GCash', 'gcash']),
    paymentStatus: pick(r, ['NOT PAID', 'PAID', 'AWAITING_PAYMENT']),
    status: 'Pending',
  };
}

// The next write a real order might see: status moves, payment lands,
// a staff edit to the total, a date correction, or deletion.
function mutate(r, order) {
  const next = { ...order };
  switch (Math.floor(r() * 6)) {
    case 0: next.status = pick(r, ['Preparing', 'Ready', 'Completed']); break;
    case 1: next.status = 'Cancelled'; break;
    case 2: next.paymentStatus = pick(r, ['PAID', 'PAYMENT_FAILED', 'AWAITING_PAYMENT']); break;
    case 3: next.totalAmount = order.totalAmount + 10; break;
    case 4: next.dateLabel = pick(r, ['2026-11-14', '2026-11-15']); break;
    case 5: next.telegramSent = true; break;
  }
  return next;
}

const sortedDays = (m) => [...m.values()]
  .filter((d) => d.orders !== 0)
  .sort((a, b) => a.date.localeCompare(b.date));

/** Day maps compared on stored totals only (zeroed items dropped). */
function normalize(days) {
  return sortedDays(days).map((d) => ({
    ...d,
    items: Object.fromEntries(Object.entries(d.items).filter(([, it]) => it.qty !== 0).sort()),
  }));
}

test('report from day summaries matches the old order scan', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const r = rng(seed);
    const orders = Array.from({ length: 60 }, () => randomOrder(r));
    const range = { start: '2020-01-01', end: '2026-11-15', isAllTime: true };
    const fromDays = lifetimeReportFromDays(daysFromOrders(orders).values(), range);
    const legacy = legacyReport(orders, range);
    // Top items only compare on quantity order when quantities differ.
    const qty = (x) => x.topItems.map((t) => [t.name, t.quantity, t.revenue]).sort();
    assert.deepStrictEqual(qty(fromDays), qty(legacy), `seed ${seed} topItems`);
    assert.deepStrictEqual(
      fromDays.topItems.map((t) => t.quantity), legacy.topItems.map((t) => t.quantity), `seed ${seed} rank order`);
    delete fromDays.topItems; delete legacy.topItems;
    assert.deepStrictEqual(fromDays, legacy, `seed ${seed}`);
  }
});

test('summing per-write deltas equals recounting the final orders', () => {
  for (let seed = 100; seed <= 140; seed++) {
    const r = rng(seed);
    const live = new Map();
    const stored = new Map(); // what dailyStats would hold after every increment
    const applyDelta = (before, after) => {
      for (const [date, d] of dayDeltas(before, after)) {
        let day = stored.get(date);
        if (!day) stored.set(date, (day = emptyDay(date)));
        day.revenue += d.revenue; day.orders += d.orders; day.itemsSold += d.itemsSold;
        for (const g of ['channel', 'entryType', 'paymentMethod']) {
          for (const [k, b] of Object.entries(d[g])) { day[g][k].revenue += b.revenue; day[g][k].count += b.count; }
        }
        for (const [k, it] of Object.entries(d.items)) {
          const slot = day.items[k] || (day.items[k] = { name: it.name, variant: it.variant, qty: 0, revenue: 0 });
          slot.qty += it.qty; slot.revenue += it.revenue;
        }
      }
    };
    for (let step = 0; step < 300; step++) {
      const ids = [...live.keys()];
      if (!ids.length || r() < 0.3) {
        const id = `o${step}`; const o = randomOrder(r);
        applyDelta(undefined, o); live.set(id, o);
      } else if (r() < 0.05) {
        const id = pick(r, ids); applyDelta(live.get(id), undefined); live.delete(id);
      } else {
        const id = pick(r, ids); const next = mutate(r, live.get(id));
        applyDelta(live.get(id), next); live.set(id, next);
      }
    }
    assert.deepStrictEqual(normalize(stored), normalize(daysFromOrders(live.values())), `seed ${seed}`);
  }
});

test('status-only and bookkeeping writes produce no stats write', () => {
  const o = { ...randomOrder(rng(7)), paymentMethod: 'Cash', status: 'Pending' };
  assert.strictEqual(dayDeltas(o, { ...o, status: 'Preparing' }).size, 0);
  assert.strictEqual(dayDeltas(o, { ...o, telegramSent: true }).size, 0);
  assert.strictEqual(dayDeltas(o, { ...o, status: 'Cancelled' }).size, 1);
});

test('a date correction moves the order between days', () => {
  const o = { ...randomOrder(rng(9)), paymentMethod: 'Cash', dateLabel: '2026-11-14' };
  const d = dayDeltas(o, { ...o, dateLabel: '2026-11-15' });
  assert.deepStrictEqual([...d.keys()].sort(), ['2026-11-14', '2026-11-15']);
  assert.strictEqual(d.get('2026-11-14').orders, -1);
  assert.strictEqual(d.get('2026-11-15').orders, 1);
});

test('unpaid GCash orders do not count until payment lands', () => {
  const o = { ...randomOrder(rng(11)), paymentMethod: 'GCash', paymentStatus: 'AWAITING_PAYMENT' };
  assert.strictEqual(contributionOf(o), null);
  const d = dayDeltas(o, { ...o, paymentStatus: 'PAID' });
  assert.strictEqual([...d.values()][0].paymentMethod.gcash.count, 1);
});

test('stored docs round-trip and tolerate missing fields', () => {
  const day = emptyDay('2026-11-15');
  applyToDay(day, contributionOf({ ...randomOrder(rng(3)), paymentMethod: 'Cash', items: [{ name: 'A/B', price: 10, quantity: 2 }], totalAmount: 20 }), 1);
  assert.deepStrictEqual(dayFromDoc('2026-11-15', JSON.parse(JSON.stringify(day))), day);
  assert.ok(day.items['A∕B∕0rbo5cj'], 'slash in item name is stored safely (lossy key carries a collision suffix)');
  const sparse = dayFromDoc('2026-11-15', { revenue: 5, orders: 1 });
  assert.strictEqual(sparse.channel.pickup.count, 0);
  assert.strictEqual(sparse.date, '2026-11-15');
});

test('dayFromDoc ignores malformed items fields and stores __proto__ safely as an own property', () => {
  const fromStr = dayFromDoc('2026-11-15', { items: 'corrupted' });
  assert.deepStrictEqual(fromStr.items, {});
  const fromArr = dayFromDoc('2026-11-15', { items: [{ name: 'Bad' }] });
  assert.deepStrictEqual(fromArr.items, {});

  const rawItems = Object.defineProperty({}, '__proto__', {
    value: { name: 'Proto Item', variant: '', qty: 2, revenue: 100 },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const parsed = dayFromDoc('2026-11-15', { items: rawItems });
  assert.strictEqual(Object.getPrototypeOf(parsed.items), Object.prototype);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(parsed.items, '__proto__'), true);
  assert.strictEqual(parsed.items['__proto__'].qty, 2);
});

test('incrementPayload builds item and bucket maps without prototype pollution', () => {
  const day = emptyDay('2026-11-25');
  Object.defineProperty(day.items, '__proto__', {
    value: { polluted: true, qty: 5, revenue: 50, name: 'Bad', variant: '' },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  day.channel.pickup = { revenue: 10, count: 1 };
  const payload = incrementPayload(day);
  assert.equal(Object.getPrototypeOf(payload.items), null);
  assert.equal(Object.getPrototypeOf(payload.channel), null);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(payload.items, '__proto__'), true);
  assert.equal(Object.getPrototypeOf(payload.items['__proto__']), null);
  assert.equal(Object.getPrototypeOf(payload.channel.pickup), null);
});

test('salesAnalyticsFromDay matches scanning today orders', () => {
  const dateLabel = '2026-11-15';
  const r = rng(42);
  const orders = Array.from({ length: 30 }, () => ({ ...randomOrder(r), dateLabel }));
  const day = daysFromOrders(orders).get(dateLabel) || emptyDay(dateLabel);
  const fromDay = salesAnalyticsFromDay(dateLabel, day);

  let totalRevenue = 0; let totalItemsSold = 0; let orderCount = 0;
  const channel = emptyChannel();
  const itemCounts = {};
  for (const data of orders) {
    if (!isCountableOrder(data)) continue;
    orderCount += 1;
    totalRevenue += data.totalAmount || 0;
    addToChannel(channel, data.type || 'Pickup', data.totalAmount || 0);
    for (const item of data.items || []) {
      const key = itemKey(item.name || 'Unknown', item.variant);
      const qty = Number(item.quantity || item.qty) || 1;
      totalItemsSold += qty;
      itemCounts[key] = (itemCounts[key] || 0) + qty;
    }
  }
  const topItems = Object.entries(itemCounts)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);
  const expected = {
    success: true,
    dateLabel,
    totalRevenue,
    totalItemsSold,
    orderCount,
    averageOrderValue: orderCount > 0 ? Math.round(totalRevenue / orderCount) : 0,
    breakdown: {
      walkIn: channel.walkIn,
      delivery: channel.delivery,
      pickup: channel.pickup,
      others: channel.others,
    },
    topItems,
  };
  assert.strictEqual(fromDay.totalRevenue, expected.totalRevenue);
  assert.strictEqual(fromDay.totalItemsSold, expected.totalItemsSold);
  assert.strictEqual(fromDay.orderCount, expected.orderCount);
  assert.strictEqual(fromDay.averageOrderValue, expected.averageOrderValue);
  assert.deepStrictEqual(fromDay.breakdown, expected.breakdown);
  assert.deepStrictEqual(fromDay.topItems.map((t) => t.count), expected.topItems.map((t) => t.count));
});

test('isDailyStatsBackfilled caches false briefly (30s) instead of re-reading every call', async () => {
  const { isDailyStatsBackfilled, resetBackfillCache, BACKFILL_NEGATIVE_CACHE_TTL_MS } = require('../lib/reporting/daily_stats');
  resetBackfillCache();
  let reads = 0;
  const fakeDb = {
    doc() {
      return {
        async get() {
          reads += 1;
          return { exists: false, get: () => undefined };
        },
      };
    },
  };
  const t0 = 50_000;
  assert.strictEqual(await isDailyStatsBackfilled(fakeDb, t0), false);
  assert.strictEqual(reads, 1);
  assert.strictEqual(await isDailyStatsBackfilled(fakeDb, t0 + 10_000), false);
  assert.strictEqual(reads, 1, 'false is served from the negative cache within its TTL');
  assert.strictEqual(await isDailyStatsBackfilled(fakeDb, t0 + BACKFILL_NEGATIVE_CACHE_TTL_MS + 1), false);
  assert.strictEqual(reads, 2, 'false re-reads after the negative TTL expires');
  resetBackfillCache();
});

test('isDailyStatsBackfilled caches true after first observation and does not cache false', async () => {
  const { isDailyStatsBackfilled, resetBackfillCache } = require('../lib/reporting/daily_stats');
  resetBackfillCache();
  let reads = 0;
  let backfilledAt = null;
  const fakeDb = {
    doc() {
      return {
        async get() {
          reads += 1;
          return {
            exists: backfilledAt !== null,
            get(field) {
              return field === 'backfilledAt' ? backfilledAt : undefined;
            },
          };
        },
      };
    },
  };

  const { BACKFILL_NEGATIVE_CACHE_TTL_MS } = require('../lib/reporting/daily_stats');
  assert.strictEqual(await isDailyStatsBackfilled(fakeDb, 0), false);
  assert.strictEqual(reads, 1);
  // Second read happens at 30001, which re-arms the negative cache to 60001.
  assert.strictEqual(await isDailyStatsBackfilled(fakeDb, BACKFILL_NEGATIVE_CACHE_TTL_MS + 1), false);
  assert.strictEqual(reads, 2, 'false must not be permanently cached');

  backfilledAt = '2026-11-21T00:00:00.000Z';
  const tTrue = BACKFILL_NEGATIVE_CACHE_TTL_MS + 1 + BACKFILL_NEGATIVE_CACHE_TTL_MS + 1;
  assert.strictEqual(await isDailyStatsBackfilled(fakeDb, tTrue), true);
  assert.strictEqual(reads, 3);
  assert.strictEqual(await isDailyStatsBackfilled(fakeDb, tTrue + 60_000), true);
  assert.strictEqual(reads, 3, 'true must be served from module cache within TTL');

  const { BACKFILL_CACHE_TTL_MS } = require('../lib/reporting/daily_stats');
  backfilledAt = null;
  assert.strictEqual(await isDailyStatsBackfilled(fakeDb, tTrue + BACKFILL_CACHE_TTL_MS + 1), false);
  assert.strictEqual(reads, 4, 'cache must expire after BACKFILL_CACHE_TTL_MS and observe reset');

  resetBackfillCache();
});

test('contributionOf and finiteNumber tolerate malformed items and non-finite numeric fields', () => {
  const { finiteNumber } = require('../lib/util');
  assert.strictEqual(finiteNumber(42), 42);
  assert.strictEqual(finiteNumber('120'), 120);
  assert.strictEqual(finiteNumber('not-a-number'), 0);
  assert.strictEqual(finiteNumber(Number.NaN), 0);
  assert.strictEqual(finiteNumber(Number.POSITIVE_INFINITY), 0);
  assert.strictEqual(finiteNumber({}), 0);

  const malformed = contributionOf({
    dateLabel: '2026-11-24',
    paymentMethod: 'Cash',
    status: 'Completed',
    totalAmount: 'bad-total',
    items: { notAnArray: true },
  });
  assert.strictEqual(malformed.amount, 0);
  assert.strictEqual(malformed.itemsSold, 0);
  assert.deepStrictEqual(malformed.items, {});

  // An order with no dateLabel derives its PHT day from the timestamp instead
  // of falling into the `unknown` bucket.
  const derived = contributionOf({
    paymentMethod: 'Cash',
    status: 'Completed',
    totalAmount: 100,
    timestamp: '2026-12-06T16:30:00.000Z',
    items: [],
  });
  assert.strictEqual(derived.date, '2026-12-07');

  const stringy = contributionOf({
    dateLabel: '2026-11-24',
    paymentMethod: 'Cash',
    status: 'Completed',
    totalAmount: '150',
    items: [null, { name: 'Wrap', price: '75', quantity: '2' }, { name: 'Bad', price: 'NaN', quantity: -3 }],
  });
  assert.strictEqual(stringy.amount, 150);
  assert.strictEqual(stringy.itemsSold, 3);
  assert.strictEqual(stringy.items.Wrap.revenue, 150);
  assert.strictEqual(stringy.items.Bad.revenue, 0);
  assert.strictEqual(stringy.items.Bad.qty, 1);
});

test('statsItemKey strips Firestore-reserved characters so custom names cannot poison the stats write', () => {
  assert.strictEqual(statsItemKey('Luna Special No. 1', ''), 'Luna Special No∕ 1∕0mq56c8');
  assert.strictEqual(statsItemKey('A/B ~ C * D [E]', ''), 'A∕B ∕ C ∕ D ∕E∕∕0g47k01');
  assert.strictEqual(statsItemKey('__proto__', ''), '∕∕proto∕∕∕1lb5uvb');
  assert.strictEqual(statsItemKey('__reserved__', 'Large'), '__reserved__ (Large)', 'variant suffix breaks the reserved pattern, key stays');
  assert.strictEqual(statsItemKey('Shawarma Wrap', 'Large'), 'Shawarma Wrap (Large)', 'built-in keys stay unchanged');
  assert.strictEqual(statsItemKey('', ''), 'Unknown');
});

test('statsItemKey is a pure function: colliding lossy names keep distinct, call-order-independent keys (B3/D1)', () => {
  // Both names sanitise to "Milo∕Oreo"; the lossy key gets a deterministic
  // hash suffix of the ORIGINAL (name, variant), so the mapping is identical
  // in every process regardless of which item was seen first.
  const dotted = statsItemKey('Milo.Oreo', '');
  const slashed = statsItemKey('Milo/Oreo', '');
  assert.strictEqual(dotted, 'Milo∕Oreo∕1fxehcn');
  assert.strictEqual(slashed, 'Milo∕Oreo∕1fks28y');
  assert.notStrictEqual(dotted, slashed);
  assert.strictEqual(statsItemKey('Milo.Oreo', ''), dotted);
  assert.strictEqual(statsItemKey('Milo/Oreo', ''), slashed);
  // Lossless (built-in) keys carry no suffix — historical stats docs keep
  // reading under the same keys.
  assert.strictEqual(statsItemKey('Shawarma Wrap', 'Large'), 'Shawarma Wrap (Large)');
  assert.strictEqual(statsItemKey('__reserved__', 'Large'), '__reserved__ (Large)');
});

test('contributionOf keeps dotted custom items under a Firestore-safe key', () => {
  const c = contributionOf({
    dateLabel: '2026-12-10',
    paymentMethod: 'Cash',
    status: 'Completed',
    totalAmount: 150,
    items: [{ name: 'Luna Special No. 1', variant: '', price: 75, quantity: 2 }],
  });
  assert.ok(c);
  assert.deepStrictEqual(Object.keys(c.items), ['Luna Special No∕ 1∕0mq56c8']);
  assert.strictEqual(c.items['Luna Special No∕ 1∕0mq56c8'].name, 'Luna Special No. 1', 'display name keeps the dot');
  const payload = incrementPayload({ ...emptyDay('2026-12-10'), revenue: 150, orders: 1, itemsSold: 2, items: c.items });
  assert.ok(Object.prototype.hasOwnProperty.call(payload.items, 'Luna Special No∕ 1∕0mq56c8'));
});

test('daily stats aggregation handles Object.prototype item names safely', () => {
  const orders = [
    {
      dateLabel: '2026-11-24',
      paymentMethod: 'Cash',
      status: 'Completed',
      totalAmount: 100,
      items: [
        { name: 'constructor', price: 25, quantity: 2 },
        { name: 'toString', price: 50, quantity: 1 },
        { name: '__proto__', price: 10, quantity: 1 },
      ],
    },
  ];
  const days = daysFromOrders(orders);
  const day = days.get('2026-11-24');
  assert.strictEqual(day.items.constructor.qty, 2);
  assert.strictEqual(day.items.toString.qty, 1);
  // `__proto__` is a reserved pattern for Firestore map keys, so statsItemKey
  // remaps it before any write; the in-memory slot stays a plain own property.
  assert.strictEqual(Object.prototype.hasOwnProperty.call(day.items, '∕∕proto∕∕∕1lb5uvb'), true);
  assert.strictEqual(day.items['∕∕proto∕∕∕1lb5uvb'].name, '__proto__');
  assert.strictEqual(Object.getPrototypeOf(day.items), Object.prototype);

  const analytics = salesAnalyticsFromDay('2026-11-24', day);
  assert.strictEqual(analytics.topItems.find((i) => i.name === 'constructor')?.count, 2);

  const lifetime = lifetimeReportFromDays(days.values(), {
    start: '2026-11-24',
    end: '2026-11-24',
    isAllTime: false,
  });
  assert.strictEqual(lifetime.topItems.find((i) => i.name === 'constructor')?.quantity, 2);
  assert.strictEqual(lifetime.topItems.find((i) => i.name === 'toString')?.quantity, 1);
});

test('Others order type aggregates into the others channel bucket', () => {
  const dateLabel = '2026-11-25';
  const day = daysFromOrders([
    {
      dateLabel,
      type: 'Others',
      entryType: 'Staff',
      paymentMethod: 'Cash',
      paymentStatus: 'PAID',
      status: 'Pending',
      totalAmount: 149,
      items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 79, quantity: 1 }],
    },
  ]).get(dateLabel);
  assert.ok(day);
  assert.deepStrictEqual(day.channel.others, { revenue: 149, count: 1 });
  assert.deepStrictEqual(day.channel.pickup, { revenue: 0, count: 0 });
  const analytics = salesAnalyticsFromDay(dateLabel, day);
  assert.deepStrictEqual(analytics.breakdown.others, { revenue: 149, count: 1 });
});

test('M6: fallback-scan circuit breaker trips and short-circuits the next scan', async () => {
  // A fresh db handle: the breaker is keyed per-db (WeakMap).
  const db = {
    collection() {
      let sawSelect = false;
      const q = {
        orderBy() { return q; },
        select() { sawSelect = true; return q; },
        limit() { return q; },
        startAfter() { return q; },
        async get() {
          // Full 1000-doc page every time: the scan would page to the
          // 20-page ceiling before throwing failed-precondition.
          return { size: 1000, docs: Array.from({ length: 1000 }, (_, i) => ({ data: () => ({ dateLabel: '2026-11-24' }) })) };
        },
      };
      return q;
    },
  };
  assert.equal(fallbackScanCircuitOpen(db), false, 'breaker starts closed');
  await assert.rejects(
    scanOrdersForDate(db, '2026-11-24'),
    (err) => err.code === 'failed-precondition',
    'the oversized fallback scan fails loud at the page ceiling',
  );
  assert.equal(fallbackScanCircuitOpen(db), true, 'the ceiling throw trips the breaker');
  await assert.rejects(
    scanOrdersForDate(db, '2026-11-24'),
    (err) => err.code === 'failed-precondition',
    'the next call short-circuits on the breaker instead of re-scanning',
  );
  // A different db handle is unaffected (per-db keying).
  assert.equal(fallbackScanCircuitOpen({}), false);
  // Tripping is idempotent and the window is bounded.
  tripFallbackScanCircuit(db, Date.now());
  assert.equal(fallbackScanCircuitOpen(db, Date.now() + 11 * 60 * 1000), false, 'breaker expires after its window');
});
