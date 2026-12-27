import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';
import vm from 'node:vm';

const kds = await import('../../app/src/staff/kds-data.ts');
const report = await import('../../app/src/staff/report-data.ts');
const { staffUsernameFor } = await import('../../app/src/kiosk/staff-hint.ts');
const { esc, icon, num, int } = await import('../../app/src/staff/ui.ts');
const { JSDOM } = await import('jsdom');
const { readPasswordCredentials } = await import('../../app/src/staff/login-credentials.ts');
const { clearStaffCaches } = await import('../../app/src/staff/cache.ts');
const { createStaffCaller } = await import('../../app/src/staff/call.ts');
const {
  createKdsFeed,
  KDS_INITIAL_FALLBACK_MS,
  KDS_CACHE_FALLBACK_MS,
  KDS_POLL_MS,
} = await import('../../app/src/staff/kds-feed.ts');

// Propagate query-busted test imports into shared staff seam modules so each
// isolated JSDOM test sees its own stubbed firebase/session adapters.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier === './call.ts' || specifier === './kds-feed.ts' || specifier === './nav.ts') &&
      context.parentURL?.includes('?')
    ) {
      const q = context.parentURL.slice(context.parentURL.indexOf('?'));
      const resolved = nextResolve(specifier, context);
      if (!resolved.url.includes('?')) {
        return { ...resolved, url: resolved.url + q };
      }
      return resolved;
    }
    return nextResolve(specifier, context);
  },
});

function createFakeClock(start = 1_700_000_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms, interval: null });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms, interval: ms });
      return id;
    },
    clearInterval: (id) => { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, t] of timers) {
          if (t.at <= target && (!earliest || t.at < earliest.at)) {
            earliestId = id;
            earliest = t;
          }
        }
        if (!earliest) break;
        now = earliest.at;
        if (earliest.interval !== null) {
          earliest.at = now + earliest.interval;
        } else {
          timers.delete(earliestId);
        }
        earliest.fn();
      }
      now = target;
    },
    pendingCount: () => timers.size,
  };
  return clock;
}

// Screen caches live in module state, so one test's board would seed the next.
test.beforeEach(() => clearStaffCaches());

test('staff cache treats future-dated entries (device clock moved back) as expired', async () => {
  const { peekCache, writeCache } = await import('../../app/src/staff/cache.ts');
  const realNow = Date.now;
  try {
    writeCache('__future_probe__', { v: 1 });
    assert.deepEqual(peekCache('__future_probe__'), { v: 1 });
    // Device clock moved backward an hour: the entry now looks future-dated.
    // Negative age must read as expired, not as fresh forever.
    Date.now = () => realNow() - 60 * 60 * 1000;
    assert.equal(peekCache('__future_probe__'), null, 'negative age must not read as fresh');
    // And the entry was dropped, so restoring the clock does not resurrect it.
    Date.now = realNow;
    assert.equal(peekCache('__future_probe__'), null);
  } finally {
    Date.now = realNow;
  }
});

/// These cases were ported from the Flutter staff screens (removed in the
/// cutover), so the kitchen and report rules stay the same.

test('month axis labels match the Flutter report', () => {
  assert.equal(report.formatMonthAxisLabel('2026-11'), "N '26");
  assert.equal(report.formatMonthAxisLabel('2025-01'), "J '25");
  assert.equal(report.formatMonthAxisLabel('unknown'), 'unknown');
  assert.equal(report.formatMonthAxisLabel('2026-13'), '2026-13');
});

test('report numbers shorten as _fmt and _shortFmt do', () => {
  assert.equal(report.fmt(999), '999');
  assert.equal(report.fmt(1202), '1.2K');
  assert.equal(report.fmt(2_500_000), '2.5M');
  assert.equal(report.shortFmt(2_500_000), '2500.0K');
});

test('date presets send the range _computeStartDate/_computeEndDate send', () => {
  // Wednesday 2026-11-18 in the Philippines.
  const today = new Date(Date.UTC(2026, 10, 18));
  assert.equal(report.presetRange('allTime', null, today), null);
  assert.deepEqual(report.presetRange('today', null, today), { startDate: '2026-11-18', endDate: '2026-11-18' });
  assert.deepEqual(report.presetRange('thisWeek', null, today), { startDate: '2026-11-16', endDate: '2026-11-18' });
  assert.deepEqual(report.presetRange('thisMonth', null, today), { startDate: '2026-11-01', endDate: '2026-11-18' });
  assert.deepEqual(report.presetRange('thisYear', null, today), { startDate: '2026-01-01', endDate: '2026-11-18' });
  assert.deepEqual(report.presetRange('custom', { start: '2026-10-01', end: '2026-10-31' }, today), { startDate: '2026-10-01', endDate: '2026-10-31' });
  // A Monday starts its own week; a Sunday belongs to the week before.
  assert.equal(report.presetRange('thisWeek', null, new Date(Date.UTC(2026, 10, 16)))?.startDate, '2026-11-16');
  assert.equal(report.presetRange('thisWeek', null, new Date(Date.UTC(2026, 10, 22)))?.startDate, '2026-11-16');
});

test('staff uids map to usernames as the Flutter session did', () => {
  assert.equal(staffUsernameFor('staff_anna'), 'anna');
  assert.equal(staffUsernameFor('staff_'), null);
  assert.equal(staffUsernameFor('anon123'), null);
});

const orders = [
  { id: 'a', orderNumber: 'LU-001', type: 'Delivery', customerName: 'Ana Reyes', timestamp: '2026-11-15T01:00:00.000Z', items: [{ name: 'S3 – Shawarma Rice', quantity: 2 }] },
  { id: 'b', orderNumber: 'LU-002', type: 'Pickup', customerName: 'Ben Cruz', timestamp: '2026-11-15T02:00:00.000Z', items: [{ name: 'Milo Craze', qty: 1 }] },
  { id: 'c', orderNumber: 'LU-003', type: 'Walk-In', entryType: 'Staff', customerName: 'Carla Lim', timestamp: '2026-11-15T03:00:00.000Z', items: [] },
  { id: 'd', orderNumber: 'LU-004', type: 'Others', entryType: 'Staff', customerName: 'Dan Reyes', timestamp: '2026-11-15T04:00:00.000Z', items: [] },
];

test('kitchen filters and search', () => {
  assert.deepEqual(kds.filterOrders(orders, 'Delivery', '').map((o) => o.id), ['a']);
  assert.deepEqual(kds.filterOrders(orders, 'Walk-In', '').map((o) => o.id), ['c']);
  assert.deepEqual(kds.filterOrders(orders, 'Others', '').map((o) => o.id), ['d']);
  assert.deepEqual(kds.filterOrders(orders, 'ALL', 'milo').map((o) => o.id), ['b']);
  assert.deepEqual(kds.filterOrders(orders, 'ALL', ' lu-003 ').map((o) => o.id), ['c']);
  // A staff-entered Pickup keeps its own chip instead of also matching
  // Walk-In; only a typeless staff order (the legacy walk-in shape) joins it.
  const staffPickup = { id: 'e', orderNumber: 'LU-005', type: 'Pickup', entryType: 'Staff', customerName: 'Eli', timestamp: '2026-11-15T05:00:00.000Z', items: [] };
  const legacyStaff = { id: 'f', orderNumber: 'LU-006', entryType: 'Staff', customerName: 'Fay', timestamp: '2026-11-15T06:00:00.000Z', items: [] };
  assert.deepEqual(kds.filterOrders([...orders, staffPickup], 'Walk-In', '').map((o) => o.id), ['c'], 'staff Pickup must not appear under Walk-In');
  assert.deepEqual(kds.filterOrders([...orders, staffPickup], 'Pickup', '').map((o) => o.id), ['b', 'e']);
  assert.deepEqual(kds.filterOrders([...orders, legacyStaff], 'Walk-In', '').map((o) => o.id), ['c', 'f'], 'typeless staff orders are still walk-ins');
});

test('kitchen ticket omits address for non-delivery Others orders', () => {
  const kdsSrc = readFileSync(new URL('../../app/src/staff/kds.ts', import.meta.url), 'utf8');
  assert.match(kdsSrc, /const delivery = \(o\.type \?\? ''\)\.toLowerCase\(\)\.includes\('delivery'\);/);
  assert.match(kdsSrc, /\$\{delivery && addr \? `<p class="kslip__addr mb">Address:/);
});

test('added fees read off the card and come out of the food total', () => {
  const withFees = { ...orders[0], total: 235, fees: [{ label: 'Delivery fee', amount: 50 }], feesTotal: 50 };
  assert.deepEqual(kds.feesOf(withFees), [{ label: 'Delivery fee', amount: 50 }]);
  assert.equal(kds.feesTotalOf(withFees), 50);
  assert.equal(kds.totalOf(withFees), 235);
  assert.equal(kds.itemsTotalOf(withFees), 185);
  // An order with no fees keeps its stored total as the food total.
  assert.deepEqual(kds.feesOf(orders[0]), []);
  assert.equal(kds.itemsTotalOf({ ...orders[0], total: 185 }), 185);
  // Junk lines from a hand-edited document never reach the card.
  assert.deepEqual(kds.feesOf({ ...orders[0], fees: [{ label: '', amount: 5 }, { label: 'Tip', amount: 0 }, { label: ' Box ', amount: 20 }] }), [{ label: 'Box', amount: 20 }]);
});

test('malformed quantities and totals never render as NaN or 0x on the board', () => {
  assert.equal(kds.qtyOf({ quantity: NaN }), 1);
  assert.equal(kds.qtyOf({ quantity: 0 }), 1);
  assert.equal(kds.qtyOf({ quantity: 'abc' }), 1);
  assert.equal(kds.qtyOf({ quantity: -3 }), 1);
  assert.equal(kds.qtyOf({ quantity: 2.9 }), 2);
  assert.equal(kds.qtyOf({ qty: 4 }), 4);
  assert.equal(kds.qtyOf({}), 1);
  assert.equal(kds.numText(NaN), '0');
  assert.equal(kds.numText(Infinity), '0');
  assert.equal(kds.numText(undefined), '0');
  assert.equal(kds.numText(null), '0');
  assert.equal(kds.numText('NaN'), '0');
  assert.equal(kds.numText('abc'), '0');
  assert.equal(kds.numText('263'), '263');
  assert.equal(kds.numText(263), '263');
  assert.equal(kds.numText(2.5), '2.5');
  // Amounts paint grouped (pesoText), the same whole-peso formatting the
  // kiosk's peso() applies — never a raw ₱20000 against the price column.
  assert.equal(kds.pesoText(263), '₱263');
  assert.equal(kds.pesoText(20000), '₱20,000');
  assert.equal(kds.pesoText(2.5), '₱2', 'fractional totals truncate to whole pesos like kiosk peso()');
  assert.equal(kds.pesoText(NaN), '₱0');
  // The rider dispatch note takes the same guarded quantity.
  const note = kds.dispatchNote({ ...orders[0], items: [{ name: 'Burger', quantity: NaN }] });
  assert.match(note, /• 1x Burger/);
});

test('a fee change re-renders the card even when nothing else moved', () => {
  const base = { ...orders[0], total: 185 };
  const withFee = { ...base, total: 235, fees: [{ label: 'Delivery fee', amount: 50 }], feesTotal: 50 };
  assert.notEqual(kds.kdsSnapshotSignature([base]), kds.kdsSnapshotSignature([withFee]));
  assert.equal(kds.kdsSnapshotSignature([withFee]), kds.kdsSnapshotSignature([{ ...withFee }]));
});

test('the dispatch note prices the fees and drops the rider-confirms line once they are set', () => {
  const withFee = kds.dispatchNote({ ...orders[0], total: 235, fees: [{ label: 'Delivery fee', amount: 50 }] });
  assert.match(withFee, /➕ Delivery fee: ₱50/);
  assert.match(withFee, /💰 Total: ₱235/);
  assert.doesNotMatch(withFee, /Confirmed by rider/);

  const withoutFee = kds.dispatchNote({ ...orders[0], total: 185 });
  assert.match(withoutFee, /💰 Food Total: ₱185/);
  assert.match(withoutFee, /Confirmed by rider upon delivery/);

  // Large totals and fees carry thousands grouping in the rider note too.
  const big = kds.dispatchNote({ ...orders[0], total: 20000, fees: [{ label: 'Delivery fee', amount: 1000 }] });
  assert.match(big, /➕ Delivery fee: ₱1,000/);
  assert.match(big, /💰 Total: ₱20,000/);
});

test('live orders win over polled ones by default, and polledWins lets manual sync override stale cache', () => {  const merged = kds.mergeKdsOrders([{ ...orders[0], status: 'Preparing' }], orders);
  assert.deepEqual(merged.map((o) => o.id), ['d', 'c', 'b', 'a']);
  assert.equal(merged[3].status, 'Preparing');
  // Manual sync after a cached snapshot must let fresh polled data win.
  const synced = kds.mergeKdsOrders([{ ...orders[0], status: 'Pending' }], [{ ...orders[0], status: 'Ready' }], true);
  assert.equal(synced[0].status, 'Ready');
  // With no live snapshot there is nothing to prefer, so polling is the board.
  assert.deepEqual(kds.mergeKdsOrders([], [{ ...orders[0], status: 'Ready' }]).map((o) => o.status), ['Ready']);

  // Stale cached snapshot must not clobber a fresher manual sync; server snapshot must replace it.
  assert.equal(kds.shouldSkipUnchangedLiveSnapshot(true, 'sig', 'sig', 1, true, true), true);
  assert.equal(kds.shouldSkipUnchangedLiveSnapshot(true, 'sig-different-cache', 'sig', 1, true, true), true);
  assert.equal(kds.shouldSkipUnchangedLiveSnapshot(true, 'sig', 'sig', 1, false, true), false);
  assert.equal(kds.kdsTabTitle(0), 'Luna Live Operations');
  assert.equal(kds.kdsTabTitle(3), '(3) Luna Live Operations');
});

test('a truncated live snapshot preserves polled active orders it could not fit', () => {
  const oldPending = { id: 'old', status: 'Pending', timestamp: '2026-12-01T01:00:00.000Z' };
  const liveNew = { id: 'new', status: 'Pending', timestamp: '2026-12-08T01:00:00.000Z' };
  // Truncated live + fresh poll: the old Pending ticket survives the snapshot.
  const kept = kds.preservePolledOnTruncatedLive([liveNew], [oldPending, liveNew], true, true);
  assert.equal(kept.polledFresh, true);
  assert.deepEqual(kept.polled.map((o) => o.id), ['new', 'old']);
  // Live data wins for overlapping ids (a completion must not resurrect as Pending).
  const completed = { ...liveNew, status: 'Completed' };
  const merged = kds.preservePolledOnTruncatedLive([completed], [{ ...liveNew, status: 'Pending' }, oldPending], true, true);
  assert.equal(merged.polled.find((o) => o.id === 'new').status, 'Completed');
  assert.ok(merged.polled.some((o) => o.id === 'old'));
  // A complete live snapshot still supersedes the poll entirely.
  assert.deepEqual(kds.preservePolledOnTruncatedLive([liveNew], [oldPending], false, true), { polled: [], polledFresh: false });
  // A stale poll must never be preserved.
  assert.deepEqual(kds.preservePolledOnTruncatedLive([liveNew], [oldPending], true, false), { polled: [], polledFresh: false });
});

test('mirror docs become callable-shaped orders', () => {
  const o = kds.kdsOrderFromDoc('x1', { ts: 'T', status: 'Pending' }, () => new Date('2026-11-15T00:00:00.000Z'));
  assert.deepEqual(o, { id: 'x1', status: 'Pending', timestamp: '2026-11-15T00:00:00.000Z', sortTime: '2026-11-15T00:00:00.000Z' });
});

test('a late-paid order sorts and ages by its payment time, not placement', () => {
  const placedEarlier = { id: 'cash', timestamp: '2026-11-15T02:00:00.000Z' };
  const paidLate = {
    id: 'gcash',
    timestamp: '2026-11-15T01:00:00.000Z',
    sortTime: '2026-11-15T03:00:00.000Z',
  };
  // Newest first by sortTime: the GCash order paid at 03:00 leads even though
  // it was placed at 01:00, before the 02:00 cash order.
  assert.deepEqual(kds.mergeKdsOrders([placedEarlier], [paidLate]).map((o) => o.id), ['gcash', 'cash']);
  assert.equal(kds.orderTimeOf(paidLate), '2026-11-15T03:00:00.000Z');
  // Ten minutes after payment it is delayed; before payment time it is not
  // (placement-relative aging would have flagged it an hour early).
  assert.equal(kds.isDelayed({ ...paidLate, status: 'Pending' }, Date.parse('2026-11-15T03:09:00.000Z')), false);
  assert.equal(kds.isDelayed({ ...paidLate, status: 'Pending' }, Date.parse('2026-11-15T03:10:00.000Z')), true);
});

test('ticket age, colour and the ten-minute delay flag', () => {
  const t0 = Date.parse('2026-11-15T01:00:00.000Z');
  const ts = '2026-11-15T01:00:00.000Z';
  assert.equal(kds.formatElapsed(ts, t0 + 30_000), 'Just now');
  assert.equal(kds.formatElapsed(ts, t0 + 9 * 60_000), '9m ago');
  assert.equal(kds.formatElapsed(ts, t0 + 75 * 60_000), '1h 15m ago');
  assert.equal(kds.formatElapsed('nope', t0), '');
  assert.equal(kds.elapsedColor(ts, t0 + 8 * 60_000), '#B45309');
  assert.equal(kds.elapsedColor(ts, t0 + 15 * 60_000), '#B3261E');
  assert.equal(kds.isDelayed({ timestamp: ts }, t0 + 10 * 60_000), true);
  assert.equal(kds.isDelayed({ timestamp: ts, status: 'Preparing' }, t0 + 60 * 60_000), false);
  assert.equal(kds.isClosedKdsStatus('Completed'), true);
  assert.equal(kds.isClosedKdsStatus('Ready'), false);
});

test('rider dispatch note carries the order, contact and map link', () => {
  const note = kds.dispatchNote({ ...orders[0], customerPhone: '09171234567', customerAddress: 'Purok 5', total: 263, lat: 9.02, lng: 125.51 });
  assert.match(note, /^🛵 \*LUNA BITES & DELIGHTS — #LU-001\*/);
  assert.match(note, /📞 Phone: 09171234567/);
  assert.match(note, /destination=9\.02,125\.51/);
  assert.match(note, / {2}• 2x S3 – Shawarma Rice/);
});

test('esc escapes HTML entities and handles nullish and numeric inputs', () => {
  assert.equal(esc(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
  assert.equal(esc("Luna's Pork Sisig"), 'Luna&#39;s Pork Sisig');
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(42), '42');
});

test('ui helpers format icons and finite numbers cleanly', () => {
  assert.match(icon('refresh_rounded', 'spin'), /^<span class="icon spin" aria-hidden="true">.*<\/span>$/);
  assert.equal(num(12.5), 12.5);
  assert.equal(num(NaN), 0);
  assert.equal(num('12'), 0);
  assert.equal(int(199.9), 199);
});

test('staff login reads password-manager autofill values without input events', () => {
  const dom = new JSDOM('<form><input name="user"><input name="pass"></form>');
  const form = dom.window.document.querySelector('form');
  form.elements.namedItem('user').value = 'ana';
  form.elements.namedItem('pass').value = 'secret';
  assert.deepEqual(readPasswordCredentials(form), { username: 'ana', password: 'secret' });
  dom.window.close();
});

test('staff service worker serves immutable assets cache-first and prunes navigation cache entries', async () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const sw = readFileSync(join(root, 'app/public/staff/sw.js'), 'utf8');
  assert.match(sw, /const immutable\s*=.*\/_astro\//);
  assert.match(sw, /const fontAsset\s*= isFontAssetPath\(url\.pathname\)/);
  assert.match(sw, /function isFontAssetPath\(pathname\)[\s\S]*\/kiosk\/fonts\//);
  assert.match(sw, /const MAX_ASSET_ENTRIES = 40/);
  assert.match(sw, /caches\.open\(CACHE\)\.then\(\(c\) => c\.match\(req, opts\)\)/);
  assert.match(sw, /if \(immutable\)\s*\{[\s\S]*matchCache\(req\)/);
  assert.match(sw, /const MAX_NAVIGATION_ENTRIES = 8/);

  // Execute sw.js with a Cache API mock whose keys() return mode: 'cors'
  // (matching the real browser Cache API, where stored Requests never have mode === 'navigate').
  const store = new Map();
  const cache = {
    async put(req, res) {
      store.set(req.url, res);
    },
    async match(req, opts) {
      if (store.has(req.url)) return store.get(req.url);
      if (opts?.ignoreSearch) {
        const target = new URL(req.url);
        for (const [k, v] of store.entries()) {
          const u = new URL(k);
          if (u.origin === target.origin && u.pathname === target.pathname) return v;
        }
      }
      return undefined;
    },
    async keys() {
      return [...store.keys()].map((url) => ({ url, mode: 'cors' }));
    },
    async delete(req) {
      return store.delete(req.url);
    },
  };
  let fetchHandler = null;
  let activateHandler = null;
  const deletedCaches = [];
  const ctx = vm.createContext({
    URL,
    Response,
    location: { origin: 'https://lunabitesanddelights.web.app' },
    self: {
      addEventListener(type, fn) {
        if (type === 'fetch') fetchHandler = fn;
        if (type === 'activate') activateHandler = fn;
      },
      skipWaiting() {},
      clients: { claim() {} },
    },
    caches: {
      async open() { return cache; },
      async keys() { return ['luna-staff-v5', 'luna-staff-v6']; },
      async delete(key) { deletedCaches.push(key); return true; },
    },
    async fetch(req) {
      if (req.url.includes('offline-query')) {
        throw new TypeError('offline');
      }
      if (req.url.includes('opaque')) {
        return { ok: true, type: 'opaque', status: 200, redirected: false, clone() { return { ok: true, type: 'opaque', status: 200, redirected: false }; } };
      }
      if (req.url.includes('partial')) {
        return { ok: true, type: 'basic', status: 206, redirected: false, clone() { return { ok: true, type: 'basic', status: 206, redirected: false }; } };
      }
      if (req.url.includes('redirected')) {
        return { ok: true, type: 'basic', status: 200, redirected: true, clone() { return { ok: true, type: 'basic', status: 200, redirected: true }; } };
      }
      return { ok: true, type: 'basic', status: 200, redirected: false, clone() { return { ok: true, type: 'basic', status: 200, redirected: false }; } };
    },
  });
  vm.runInContext(sw, ctx);
  assert.ok(fetchHandler, 'sw.js should register a fetch listener');
  assert.ok(activateHandler, 'sw.js should register an activate listener');

  const activateWaits = [];
  activateHandler({ waitUntil(p) { activateWaits.push(p); } });
  await Promise.all(activateWaits);
  assert.deepEqual(deletedCaches, ['luna-staff-v5', 'luna-staff-v6'], 'activate should purge previous staff cache versions');

  // Seed non-navigation assets that must never be evicted by navigation pruning.
  store.set('https://lunabitesanddelights.web.app/_astro/app.js', { ok: true });
  store.set('https://lunabitesanddelights.web.app/kiosk/fonts/inter.woff2', { ok: true });
  store.set('https://lunabitesanddelights.web.app/kiosk/images/luna_logo.webp', { ok: true });

  for (let i = 0; i < 10; i++) {
    const waits = [];
    let responsePromise = null;
    fetchHandler({
      request: {
        method: 'GET',
        mode: 'navigate',
        url: `https://lunabitesanddelights.web.app/staff/page-${i}`,
      },
      respondWith(p) { responsePromise = p; },
      waitUntil(p) { waits.push(p); },
    });
    await responsePromise;
    await Promise.all(waits);
  }

  const cachedUrls = [...store.keys()];
  const navUrls = cachedUrls.filter((u) => u.includes('/staff/page-'));
  assert.equal(navUrls.length, 8, 'navigation cache should be pruned to MAX_NAVIGATION_ENTRIES');
  assert.equal(navUrls[0], 'https://lunabitesanddelights.web.app/staff/page-2');
  assert.equal(navUrls[7], 'https://lunabitesanddelights.web.app/staff/page-9');
  assert.ok(store.has('https://lunabitesanddelights.web.app/_astro/app.js'));
  assert.ok(store.has('https://lunabitesanddelights.web.app/kiosk/fonts/inter.woff2'));
  assert.ok(store.has('https://lunabitesanddelights.web.app/kiosk/images/luna_logo.webp'));

  // 206 Partial Content responses are ok=true but Cache.put() rejects them;
  // verify the worker skips caching them.
  const partialWaits = [];
  let partialRes = null;
  fetchHandler({
    request: {
      method: 'GET',
      mode: 'cors',
      url: 'https://lunabitesanddelights.web.app/_astro/partial.js',
    },
    respondWith(p) { partialRes = p; },
    waitUntil(p) { partialWaits.push(p); },
  });
  await partialRes;
  await Promise.all(partialWaits);
  assert.equal(store.has('https://lunabitesanddelights.web.app/_astro/partial.js'), false);

  // Redirected 200 navigation responses break offline navigate mode if cached;
  // verify the worker skips caching them.
  const redirectWaits = [];
  let redirectRes = null;
  fetchHandler({
    request: {
      method: 'GET',
      mode: 'navigate',
      url: 'https://lunabitesanddelights.web.app/staff/redirected',
    },
    respondWith(p) { redirectRes = p; },
    waitUntil(p) { redirectWaits.push(p); },
  });
  await redirectRes;
  await Promise.all(redirectWaits);
  assert.equal(store.has('https://lunabitesanddelights.web.app/staff/redirected'), false);

  // Opaque responses must never be cached.
  const opaqueWaits = [];
  let opaqueRes = null;
  fetchHandler({
    request: {
      method: 'GET',
      mode: 'navigate',
      url: 'https://lunabitesanddelights.web.app/staff/opaque',
    },
    respondWith(p) { opaqueRes = p; },
    waitUntil(p) { opaqueWaits.push(p); },
  });
  await opaqueRes;
  await Promise.all(opaqueWaits);
  assert.equal(store.has('https://lunabitesanddelights.web.app/staff/opaque'), false);

  // Offline navigation with query params falls back to the cached shell via ignoreSearch.
  const cachedShell = { ok: true, type: 'basic', status: 200, body: 'kds-shell' };
  store.set('https://lunabitesanddelights.web.app/staff/offline-query', cachedShell);
  let offlineRes = null;
  fetchHandler({
    request: {
      method: 'GET',
      mode: 'navigate',
      url: 'https://lunabitesanddelights.web.app/staff/offline-query?source=pwa',
    },
    respondWith(p) { offlineRes = p; },
    waitUntil() {},
  });
  assert.equal(await offlineRes, cachedShell);

  // Logos are unhashed assets: a cached logo must resolve without waiting for
  // the network (cache-first + background revalidate), not network-first.
  const cachedLogo = { ok: true, type: 'basic', status: 200, body: 'logo-bytes' };
  store.set('https://lunabitesanddelights.web.app/kiosk/images/luna_logo.webp', cachedLogo);
  let logoRes = null;
  const logoWaits = [];
  fetchHandler({
    request: {
      method: 'GET',
      mode: 'no-cors',
      url: 'https://lunabitesanddelights.web.app/kiosk/images/luna_logo.webp',
    },
    respondWith(p) { logoRes = p; },
    waitUntil(p) { logoWaits.push(p); },
  });
  assert.equal(await logoRes, cachedLogo, 'cached logo must be served cache-first, not network-first');
  await Promise.all(logoWaits.map((p) => Promise.resolve(p).catch(() => {})));
});

test('tokenErrorAction preserves offline staff sessions instead of logging out on network error', async () => {
  const { tokenErrorAction } = await import('../../app/src/staff/session.ts');
  assert.equal(tokenErrorAction('auth/network-request-failed', true), 'keep');
  assert.equal(tokenErrorAction('auth/network-request-failed', false), 'defer');
  assert.equal(tokenErrorAction('auth/user-token-expired', false), 'logout');
  assert.equal(tokenErrorAction('auth/id-token-revoked', true), 'logout');
});

test('kds delayed badge keeps INK contrast on elapsed-time ticks and dashboard handles non-admin badge', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const kdsSrc = readFileSync(join(root, 'app/src/staff/kds.ts'), 'utf8');
  assert.match(kdsSrc, /ageEl\.style\.color\s*=\s*delayed\s*\?\s*INK\s*:\s*elapsedColor\(ts,\s*now\)/);
  // The 30 s tick patches the card in place; rebuilding every column on each
  // delayed-flag flip stalls a cheap tablet for no visible gain.
  const tick = kdsSrc.slice(
    kdsSrc.indexOf('function refreshElapsedTimes'),
    kdsSrc.indexOf('const onVisibilityChange'),
  );
  assert.doesNotMatch(tick, /renderBoard\(\)/);
  assert.match(tick, /cardEl\.classList\.toggle\('is-delayed', delayed\)/);
  assert.match(tick, /ageEl\.classList\.toggle\('is-delayed', delayed\)/);
  assert.match(tick, /glyphEl\.textContent = glyph\(delayed \? 'warning_amber_rounded' : 'access_time_rounded'\)/);

  const dashSrc = readFileSync(join(root, 'app/src/staff/dashboard.ts'), 'utf8');
  assert.match(dashSrc, /staff\?\.isAdmin\s*\?\s*'ADMIN DASHBOARD'\s*:\s*'STAFF DASHBOARD'/);
  assert.match(dashSrc, /if\s*\(sheetLoading\s*\|\|\s*!getStaff\(\)\)\s*return;/);
  assert.match(dashSrc, /if\s*\(disposed\s*\|\|\s*!getStaff\(\)\)\s*return;/);
  assert.match(dashSrc, /if\s*\(seq\s*!==\s*fetchSeq\)\s*\{[^}]*Refreshing orders/, 'a raced sheet fetch gives feedback instead of silently returning');

  const checkoutSubmitSrc = readFileSync(join(root, 'app/src/kiosk/checkout-submit.ts'), 'utf8');
  assert.match(checkoutSubmitSrc, /isWalkIn:\s*order\.type\s*===\s*'Walk-In'/);

  // Staff login returns cleanup wired by gate.ts
  const loginSrc = readFileSync(join(root, 'app/src/staff/login.ts'), 'utf8');
  assert.match(loginSrc, /export function mountLogin\(root: HTMLElement\): \(\) => void/);
  assert.match(loginSrc, /readPasswordCredentials\(e\.target as HTMLFormElement\)/);
  assert.match(loginSrc, /removeEventListener\('keydown',\s*onKey\)/);
  const gateSrc = readFileSync(join(root, 'app/src/staff/gate.ts'), 'utf8');
  assert.match(kdsSrc, /board\.querySelector<HTMLButtonElement>\([^\n]*data-tab=\"\$\{next\}\"[^\n]*\)\?\.focus\(\)/);
  assert.match(kdsSrc, /event\.key === 'ArrowRight'[\s\S]*event\.key === 'ArrowLeft'[\s\S]*event\.key === 'Home'[\s\S]*event\.key === 'End'/);
  assert.match(gateSrc, /leaveScreen\(wasScreen\);\s*disposeLogin = mountLogin\(root\) \?\? null;/);
});

test('createStaffCaller classifies auth, rejected, and offline failures through one seam', async () => {
  let logouts = 0;
  const authCaller = createStaffCaller({
    invoke: async () => { throw { code: 'functions/unauthenticated', message: 'Expired' }; },
    onAuthExpired: () => { logouts++; },
  });
  const authRes = await authCaller('getActiveOrders');
  assert.equal(authRes.ok, false);
  assert.equal(authRes.kind, 'auth');
  assert.equal(authRes.code, 'unauthenticated');
  assert.equal(logouts, 1);

  const rejectedCaller = createStaffCaller({
    invoke: async () => { throw { code: 'functions/invalid-argument', message: 'Bad status' }; },
    onAuthExpired: () => { logouts++; },
  });
  const rejRes = await rejectedCaller('updateOrderStatus', {}, { prefix: 'Could not update' });
  assert.equal(rejRes.ok, false);
  assert.equal(rejRes.kind, 'rejected');
  assert.equal(rejRes.message, 'Could not update: Bad status');
  assert.equal(logouts, 1);

  const offlineCaller = createStaffCaller({
    invoke: async () => { throw new Error('network down'); },
    onAuthExpired: () => { logouts++; },
  });
  const offRes = await offlineCaller('getActiveOrders', {}, { offline: 'Offline retry' });
  assert.equal(offRes.ok, false);
  assert.equal(offRes.kind, 'offline');
  assert.equal(offRes.message, 'Offline retry');
});

test('updateStaffPin wrong current password stays inline (by code, audit L4); real expiry stays auth', async () => {
  let logouts = 0;
  const pinCaller = createStaffCaller({
    invoke: async () => { throw { code: 'functions/failed-precondition', message: 'Invalid current password' }; },
    onAuthExpired: () => { logouts++; },
  });
  const opts = { logoutOnAuth: false, signedInCodes: ['failed-precondition'] };
  const wrongRes = await pinCaller('updateStaffPin', {}, opts);
  assert.equal(wrongRes.ok, false);
  assert.equal(wrongRes.kind, 'rejected');
  assert.equal(wrongRes.message, 'Invalid current password');
  assert.equal(logouts, 0);

  // The listing is actually consumed (review D5/R3): with BOTH options
  // present, a listed code short-circuits to `rejected` above the auth
  // gate — even when the code is non-auth and the message matches nothing.
  const bothOpts = { logoutOnAuth: false, signedInCodes: ['failed-precondition'], signedInMessages: ['never-matches'] };
  const bothRes = await pinCaller('updateStaffPin', {}, bothOpts);
  assert.equal(bothRes.kind, 'rejected', 'signedInCodes fires above the isAuthCode gate');
  assert.equal(logouts, 0);

  // Codes win over messages (structured beats prose): a LISTED auth code
  // with a session-reason message still reads signed-in.
  const listedAuthCaller = createStaffCaller({
    invoke: async () => { throw { code: 'functions/unauthenticated', message: 'Session revoked. Sign in again.' }; },
    onAuthExpired: () => { logouts++; },
  });
  const listedRes = await listedAuthCaller('updateStaffPin', {}, { logoutOnAuth: false, signedInCodes: ['unauthenticated'], signedInMessages: ['Session revoked'] });
  assert.equal(listedRes.kind, 'rejected', 'a listed code wins over a session-reason message');
  assert.equal(logouts, 0);

  // Structured codes are checked before prose: a session reason carrying
  // the signed-in message text can no longer downgrade a real expiry.
  const proseCaller = createStaffCaller({
    invoke: async () => { throw { code: 'functions/unauthenticated', message: 'Invalid current password' }; },
    onAuthExpired: () => { logouts++; },
  });
  const proseRes = await proseCaller('updateStaffPin', {}, opts);
  assert.equal(proseRes.kind, 'auth', 'code check wins over message prose');

  // Same permission-denied code with a session reason keeps kind 'auth' and
  // carries the server message for the caller to branch on.
  const revokedCaller = createStaffCaller({
    invoke: async () => { throw { code: 'functions/permission-denied', message: 'Session revoked. Sign in again.' }; },
    onAuthExpired: () => { logouts++; },
  });
  const revokedRes = await revokedCaller('updateStaffPin', {}, opts);
  assert.equal(revokedRes.ok, false);
  assert.equal(revokedRes.kind, 'auth');
  assert.equal(revokedRes.serverMessage, 'Session revoked. Sign in again.');
  assert.equal(logouts, 0); // logoutOnAuth: false suppresses automatic sign-out here

  // The dialog passes the allowlist so a wrong current password does not
  // read as an expired session.
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const dashboardSrc = readFileSync(join(repoRoot, 'app/src/staff/dashboard.ts'), 'utf8');
  assert.match(dashboardSrc, /signedInCodes:\s*\['failed-precondition'\]/);
});

test('createKdsFeed skips unchanged metadata snapshots, falls back to polling, and halts on auth error', async () => {
  const clock = createFakeClock();
  let onEvent = null;
  let onError = null;
  let unsubCalls = 0;
  const polledOrders = [{ id: 'o1', orderNumber: '101', status: 'Preparing', timestamp: '2026-12-07T00:00:00Z' }];
  const liveOrders = [{ id: 'o1', orderNumber: '101', status: 'Pending', timestamp: '2026-12-07T00:00:00Z' }];
  let syncCalls = 0;

  const feed = createKdsFeed({
    isSignedIn: () => true,
    clock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: async () => {
        syncCalls++;
        return { success: true, orders: polledOrders, truncated: false, scanned: 1 };
      },
      onAuthExpired: () => {},
    }),
    listen: async (ev, err) => {
      onEvent = ev;
      onError = err;
      return () => { unsubCalls++; };
    },
  });

  await feed.open();
  onEvent({ orders: liveOrders, fromCache: false, docCount: 1, hasDocChanges: true });
  const v1 = feed.getSnapshot().ordersVersion;
  assert.equal(feed.getSnapshot().mode, 'live');
  assert.equal(feed.getSnapshot().orders[0].status, 'Pending');

  // Metadata-only snapshot with identical orders must NOT bump ordersVersion.
  onEvent({ orders: liveOrders, fromCache: false, docCount: 1, hasDocChanges: false });
  assert.equal(feed.getSnapshot().ordersVersion, v1);

  // Listener error drops retained live snapshot and hands board to polling.
  onError({ code: 'firestore/unavailable' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(feed.getSnapshot().mode, 'polling');
  assert.equal(syncCalls, 1);
  assert.equal(feed.getSnapshot().orders[0].status, 'Preparing');

  // Auth error halts the feed, clears all timers, and unsubscribes.
  feed.haltAuth('Session expired');
  assert.equal(feed.getSnapshot().mode, 'halted');
  assert.equal(feed.getSnapshot().authHalted, true);
  assert.equal(clock.pendingCount(), 0);
  assert.ok(unsubCalls >= 1);

  // Sync after halt is a no-op.
  await feed.sync({ force: true });
  assert.equal(syncCalls, 1);
  feed.dispose();
});

test('createKdsFeed keeps polling while truncated so preserved orders reconcile', async () => {
  const clock = createFakeClock();
  let onEvent = null;
  const old = { id: 'old', orderNumber: '100', status: 'Pending', timestamp: '2026-12-01T00:00:00Z' };
  const newer = { id: 'new', orderNumber: '200', status: 'Pending', timestamp: '2026-12-08T00:00:00Z' };
  let serverOrders = [old];
  let syncCalls = 0;
  const feed = createKdsFeed({
    isSignedIn: () => true,
    clock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: async () => {
        syncCalls++;
        return { success: true, orders: serverOrders, truncated: false, scanned: serverOrders.length };
      },
      onAuthExpired: () => {},
    }),
    listen: async (ev) => {
      onEvent = ev;
      return () => {};
    },
  });

  await feed.open();
  await feed.sync();
  assert.deepEqual(feed.getSnapshot().orders.map((o) => o.id), ['old']);

  // Truncated live snapshot (201st sentinel doc): the polled old ticket is preserved.
  onEvent({ orders: [newer], fromCache: false, docCount: 201, hasDocChanges: true });
  assert.deepEqual(feed.getSnapshot().orders.map((o) => o.id), ['new', 'old']);
  const callsBeforePoll = syncCalls;

  // The old ticket completes server-side, so the active poll no longer has it.
  // The retained 20s poll must replace `polled` and evict it from the board.
  serverOrders = [newer];
  clock.advance(20_000);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(syncCalls > callsBeforePoll, 'truncated live window must keep polling');
  assert.deepEqual(feed.getSnapshot().orders.map((o) => o.id), ['new']);
  // The poll's own scan was complete (truncated: false), but the live window
  // is still truncated, so the snapshot must keep reporting truncated.
  assert.equal(feed.getSnapshot().truncated, true);
  feed.dispose();
});

test('createKdsFeed does not flag exactly-limit live boards as truncated', async () => {
  const clock = createFakeClock();
  let onEvent = null;
  const newer = { id: 'new', orderNumber: '200', status: 'Pending', timestamp: '2026-12-08T00:00:00Z' };
  let syncCalls = 0;
  const feed = createKdsFeed({
    isSignedIn: () => true,
    clock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: async () => {
        syncCalls++;
        return { success: true, orders: [newer], truncated: false, scanned: 1 };
      },
      onAuthExpired: () => {},
    }),
    listen: async (ev) => {
      onEvent = ev;
      return () => {};
    },
  });
  await feed.open();
  // Exactly 200 docs fill the board without truncation (sentinel is the 201st).
  onEvent({ orders: [newer], fromCache: false, docCount: 200, hasDocChanges: true });
  assert.equal(feed.getSnapshot().truncated, false, 'a full-but-complete board must not show the partial banner');
  const callsBefore = syncCalls;
  clock.advance(20_000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(syncCalls, callsBefore, 'a complete live window needs no fallback poll');
  feed.dispose();
});

test('createKdsFeed does not bump ordersVersion for an unchanged poll, but does when orders or the projection change', async () => {
  const clock = createFakeClock();
  let serverOrders = [{ id: 'o1', orderNumber: '101', status: 'Pending', timestamp: '2026-12-07T00:00:00Z', items: [{ name: 'S3', quantity: 1 }], total: 60 }];
  const feed = createKdsFeed({
    isSignedIn: () => true,
    clock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: async () => ({ success: true, orders: serverOrders, truncated: false, scanned: serverOrders.length }),
      onAuthExpired: () => {},
    }),
    listen: async () => () => {},
  });

  await feed.open();
  await feed.sync({ force: true });
  const v1 = feed.getSnapshot().ordersVersion;
  assert.ok(v1 > 0, 'first publish bumps ordersVersion');

  // The 20s poll returning the same orders must not trigger a board rebuild.
  await feed.sync({ force: true });
  assert.equal(feed.getSnapshot().ordersVersion, v1, 'unchanged poll must not bump ordersVersion');

  // A real change (status moved) still bumps and repaints.
  serverOrders = [{ ...serverOrders[0], status: 'Preparing' }];
  await feed.sync({ force: true });
  const v2 = feed.getSnapshot().ordersVersion;
  assert.ok(v2 > v1, 'changed poll must bump ordersVersion');
  assert.equal(feed.getSnapshot().orders[0].status, 'Preparing');

  // Toggling the History projection bumps even when the visible list is the
  // same, so the Completed column/tab can appear or disappear.
  feed.setShowCompleted(true);
  assert.ok(feed.getSnapshot().ordersVersion > v2, 'showCompleted toggle must bump ordersVersion');
  feed.dispose();
});

test('createKdsFeed abandons a hung silent start on fallback and ignores its late settle', async () => {
  const clock = createFakeClock();
  let starts = 0;
  let onEvent = null;
  const unsubs = [];
  const releaseByStart = new Map();
  const feed = createKdsFeed({
    isSignedIn: () => true,
    clock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: async () => ({ success: true, orders: [], truncated: false, scanned: 0 }),
      onAuthExpired: () => {},
    }),
    listen: async (ev) => {
      starts += 1;
      const n = starts;
      onEvent = ev;
      if (n === 1) return () => { unsubs.push(n); };
      return new Promise((resolve) => { releaseByStart.set(n, () => resolve(() => { unsubs.push(n); })); });
    },
  });

  await feed.open();
  assert.equal(starts, 1);
  onEvent({ orders: [{ id: 'o1', orderNumber: '101', status: 'Pending', timestamp: '2026-12-07T00:00:00Z' }], fromCache: false, docCount: 1, hasDocChanges: true });

  // First lookback refresh starts a silent listen that hangs in registration.
  clock.advance(6 * 60 * 60 * 1000);
  assert.equal(starts, 2);

  // The initial-fallback window declares that start failed even though the
  // first listener is live, so the next lookback may start a fresh listener
  // instead of being latched out forever.
  clock.advance(KDS_INITIAL_FALLBACK_MS);
  // Stop at the lookback fire time: a full 6h here would also cross start 3's
  // own 4s fallback timer (scheduled from the previous advance's 4s offset).
  clock.advance(6 * 60 * 60 * 1000 - KDS_INITIAL_FALLBACK_MS);
  assert.equal(starts, 3);

  // The abandoned start settles late: it must unsubscribe itself and not
  // overwrite the newer start's listener slot.
  releaseByStart.get(2)();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(unsubs, [2], 'stale settle unsubscribes only its own listener');

  // The newer start lands and replaces the first listener as usual.
  releaseByStart.get(3)();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(unsubs, [2, 1], 'newer settle replaces the previous listener');
  clock.advance(6 * 60 * 60 * 1000);
  assert.equal(starts, 4, 'later lookbacks keep working after the stale settle');
  releaseByStart.get(4)();
  await new Promise((r) => setTimeout(r, 0));
  feed.dispose();
});

test('kdsLiveQueryFields filters active statuses by default and includes all statuses for History (F3)', () => {
  const active = kds.kdsLiveQueryFields(false);
  assert.deepEqual([...active.statuses], ['Pending', 'Preparing', 'Ready']);
  assert.equal(active.lookbackMs, kds.KDS_LOOKBACK_MS);
  assert.equal(active.limit, kds.KDS_QUERY_LIMIT);
  const history = kds.kdsLiveQueryFields(true);
  assert.equal(history.statuses, null, 'History streams every status in the lookback');
});

test('createKdsFeed restarts its live listener when the History toggle flips (F3)', async () => {
  const clock = createFakeClock();
  let starts = 0;
  const unsubs = [];
  const feed = createKdsFeed({
    isSignedIn: () => true,
    clock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: async () => ({ success: true, orders: [], truncated: false, scanned: 0 }),
      onAuthExpired: () => {},
    }),
    listen: async (ev) => {
      starts += 1;
      const n = starts;
      // Go live immediately: with isLive=true the reconnect/poll fallback
      // timers never arm, so later `starts` growth can only come from the
      // lookback interval (the R2-D1 vacuous-guard fix).
      ev({ orders: [], fromCache: false, docCount: 0, hasDocChanges: true });
      return () => { unsubs.push(n); };
    },
  });

  await feed.open();
  assert.equal(starts, 1);
  feed.setShowCompleted(true);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(starts, 2, 'toggling History must re-register the live listener with the new query shape');
  assert.deepEqual(unsubs, [1], 'the previous listener is torn down');
  feed.setShowCompleted(false);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(starts, 3, 'toggling back must re-register the status-filtered listener');
  // D1/R2-D1: the toggle restart tears listener timers down — the 6h
  // lookback interval must survive it (re-armed), or the live window anchor
  // freezes. The stub is live, so no reconnect loop can inflate `starts`:
  // removing the re-arm makes this advance a no-op and the guard fails.
  const beforeLookback = starts;
  clock.advance(6 * 60 * 60 * 1000);
  assert.ok(starts > beforeLookback, 'lookback refresh still fires after History toggles');
  feed.dispose();
});

test('createKdsFeed still processes live listener errors after an offline blip', async () => {
  const clock = createFakeClock();
  let onEvent = null;
  let onError = null;
  const feed = createKdsFeed({
    isSignedIn: () => true,
    clock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: async () => ({ success: true, orders: [], truncated: false, scanned: 0 }),
      onAuthExpired: () => {},
    }),
    listen: async (ev, err) => {
      onEvent = ev;
      onError = err;
      return () => {};
    },
  });

  await feed.open();
  onEvent({ orders: [{ id: 'o1', orderNumber: '101', status: 'Pending', timestamp: '2026-12-07T00:00:00Z' }], fromCache: false, docCount: 1, hasDocChanges: true });
  assert.equal(feed.getSnapshot().isLive, true);

  feed.setOffline(true);
  feed.setOffline(false);
  onError({ code: 'firestore/unavailable' });
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(feed.getSnapshot().isLive, false, 'live listener error after an offline blip still falls back to polling');
  feed.dispose();
});

test('createKdsFeed truncated-live poll chain survives an offline blip', async () => {
  const clock = createFakeClock();
  let onEvent = null;
  const newer = { id: 'new', orderNumber: '200', status: 'Pending', timestamp: '2026-12-08T00:00:00Z' };
  let syncCalls = 0;
  const feed = createKdsFeed({
    isSignedIn: () => true,
    clock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: async () => {
        syncCalls++;
        return { success: true, orders: [newer], truncated: false, scanned: 1 };
      },
      onAuthExpired: () => {},
    }),
    listen: async (ev) => {
      onEvent = ev;
      return () => {};
    },
  });

  await feed.open();
  // Truncated live window: the adaptive reconciliation poll is armed at
  // nextPollDelay() = KDS_POLL_MS * 2 (one truncation step backoff), not the
  // base 20s — advancing exactly KDS_POLL_MS would not cross the deadline.
  onEvent({ orders: [newer], fromCache: false, docCount: 201, hasDocChanges: true });
  assert.equal(feed.getSnapshot().truncated, true);

  // The poll timer fires while offline: it must not kill the chain, and
  // coming back online with a live, non-cached board must re-arm it —
  // otherwise completed tickets linger and outside-window orders never
  // surface until an unrelated event reschedules.
  const callsBeforeBlip = syncCalls;
  feed.setOffline(true);
  // Advance past the poll deadline while offline so the timer actually FIRES
  // offline — the pre-fix bug: an offline fire neither syncs nor reschedules,
  // killing the chain, and setOffline(false) on a live non-cached board takes
  // neither recovery branch. The deadline is the truncated backoff
  // (KDS_POLL_MS * 2), so advance 2x + 1ms to cross it strictly inside.
  clock.advance(KDS_POLL_MS * 2 + 1);
  await Promise.resolve();
  assert.equal(syncCalls, callsBeforeBlip, 'no sync fires while offline');
  feed.setOffline(false);
  clock.advance(KDS_POLL_MS * 2 + 1);
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(syncCalls > callsBeforeBlip, 'truncated-live poll resumes after the offline blip without a doc change');
  feed.dispose();
});

test('createKdsFeed ignores a hung start settling after abandonment, before any newer start', async () => {
  const clock = createFakeClock();
  let starts = 0;
  let onEvent = null;
  const unsubs = [];
  const releaseByStart = new Map();
  const feed = createKdsFeed({
    isSignedIn: () => true,
    clock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: async () => ({ success: true, orders: [], truncated: false, scanned: 0 }),
      onAuthExpired: () => {},
    }),
    listen: async (ev) => {
      starts += 1;
      const n = starts;
      onEvent = ev;
      if (n === 1) return () => { unsubs.push(n); };
      return new Promise((resolve) => { releaseByStart.set(n, () => resolve(() => { unsubs.push(n); })); });
    },
  });

  await feed.open();
  onEvent({ orders: [{ id: 'o1', orderNumber: '101', status: 'Pending', timestamp: '2026-12-07T00:00:00Z' }], fromCache: false, docCount: 1, hasDocChanges: true });

  clock.advance(6 * 60 * 60 * 1000);
  assert.equal(starts, 2);
  // Fallback window abandons the hung silent start while listener 1 is live.
  clock.advance(KDS_INITIAL_FALLBACK_MS);

  releaseByStart.get(2)();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(unsubs, [2], 'abandoned start unsubscribes itself on late settle');
  assert.equal(feed.getSnapshot().isLive, true, 'late settle does not tear down the healthy live listener');

  clock.advance(6 * 60 * 60 * 1000 - KDS_INITIAL_FALLBACK_MS);
  assert.equal(starts, 3, 'next lookback starts fresh after the abandoned settle');
  releaseByStart.get(3)();
  await new Promise((r) => setTimeout(r, 0));
  feed.dispose();
});

test('createKdsFeed initial timeout, cache stall fallback, history toggle, and forced post-mutation sync', async () => {
  const clock = createFakeClock();
  let onEvent = null;
  let resolveFirstSync = null;
  let syncCount = 0;
  let lastParams = null;

  const feed = createKdsFeed({
    isSignedIn: () => true,
    clock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: (_name, params) => {
        syncCount++;
        lastParams = params;
        if (syncCount === 1) {
          return new Promise((r) => { resolveFirstSync = r; });
        }
        return Promise.resolve({
          success: true,
          orders: [{ id: 'o2', orderNumber: '102', status: 'Completed', timestamp: '2026-12-07T00:00:00Z' }],
          truncated: false,
          scanned: 1,
        });
      },
      onAuthExpired: () => {},
    }),
    listen: async (ev) => {
      onEvent = ev;
      return () => {};
    },
  });

  await feed.open();
  // Stalled initial connect falls back to polling after KDS_INITIAL_FALLBACK_MS.
  clock.advance(KDS_INITIAL_FALLBACK_MS);
  assert.equal(syncCount, 1);
  assert.equal(feed.getSnapshot().mode, 'polling');

  // Forced post-mutation sync supersedes the in-flight silent poll.
  const forced = feed.sync({ silent: true, force: true });
  assert.equal(syncCount, 2);
  await forced;
  // Stale first poll resolving later must be ignored.
  resolveFirstSync({ success: true, orders: [{ id: 'stale', status: 'Pending' }] });
  await Promise.resolve();
  assert.equal(feed.getSnapshot().allOrders[0].id, 'o2');

  // History toggle publishes completed orders and triggers a poll when not live.
  feed.setShowCompleted(true);
  await Promise.resolve();
  assert.equal(lastParams.includeCompleted, true);
  assert.equal(feed.getSnapshot().orders.length, 1);
  feed.dispose();

  // On a fresh feed, a stuck cache snapshot falls back to polling after KDS_CACHE_FALLBACK_MS.
  const cacheClock = createFakeClock();
  let onCacheEvent = null;
  let cachePolls = 0;
  const cacheFeed = createKdsFeed({
    isSignedIn: () => true,
    clock: cacheClock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: async () => {
        cachePolls++;
        return { success: true, orders: [{ id: 'p1', status: 'Pending' }], truncated: false, scanned: 1 };
      },
      onAuthExpired: () => {},
    }),
    listen: async (ev) => {
      onCacheEvent = ev;
      return () => {};
    },
  });
  await cacheFeed.open();
  onCacheEvent({ orders: [{ id: 'c1', status: 'Pending' }], fromCache: true, docCount: 1 });
  assert.equal(cacheFeed.getSnapshot().mode, 'cached');
  cacheClock.advance(KDS_CACHE_FALLBACK_MS);
  assert.ok(cachePolls >= 1);
  cacheClock.advance(KDS_POLL_MS);
  cacheFeed.dispose();
});

test('kiosk menu sheet and GCash page recover from a second tap and a failed retry', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

  const menuSrc = readFileSync(join(root, 'app/src/pages/kiosk/menu.astro'), 'utf8');
  // showModal() on an already-open dialog throws InvalidStateError.
  assert.match(menuSrc, /if \(sheet\.open\) return Promise\.resolve\(\);/);
  assert.match(menuSrc, /sheet\.showModal\(\);/);

  const gcashSrc = readFileSync(join(root, 'app/src/pages/kiosk/gcash.astro'), 'utf8');
  // A retry must drop the previous session before asking for a new one…
  assert.match(gcashSrc, /checkoutUrl = null;\s*sessionId = null;\s*setVerifyError\(null\);/);
  // …validate both URL and sessionId via parseCheckoutSessionResponse and clear stale verify errors.
  assert.match(gcashSrc, /const parsed = parseCheckoutSessionResponse\(data\);/);
  assert.match(gcashSrc, /sessionId = parsed\.sessionId;\s*setVerifyError\(null\);/);
});

test('mountLogin cancels backspace long-press on pointercancel and ignores late verifyStaff after dispose', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevClearTimeout = globalThis.clearTimeout;

  const timers = new Map();
  let nextTimerId = 1000;
  dom.window.setTimeout = (fn) => {
    const id = nextTimerId++;
    timers.set(id, fn);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    if (timers.has(id)) {
      timers.delete(id);
      return;
    }
    prevClearTimeout(id);
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  let resolveVerify = null;
  let signInCalls = 0;
  let snackCalls = 0;
  globalThis.__loginStubs = {
    callFn: () => new Promise((resolve) => { resolveVerify = resolve; }),
    signInWithToken: async () => { signInCalls += 1; },
    snack: () => { snackCalls += 1; },
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/login.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://login-firebase', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://login-session', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://login-snackbar', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://login-firebase') {
        return {
          format: 'module',
          source: 'export const callFn = (...args) => globalThis.__loginStubs.callFn(...args);',
          shortCircuit: true,
        };
      }
      if (url === 'stub://login-session') {
        return {
          format: 'module',
          source: 'export const fnError = () => null; export const signInWithToken = (...args) => globalThis.__loginStubs.signInWithToken(...args);',
          shortCircuit: true,
        };
      }
      if (url === 'stub://login-snackbar') {
        return {
          format: 'module',
          source: 'export const snack = (...args) => globalThis.__loginStubs.snack(...args);',
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { mountLogin } = await import('../../app/src/staff/login.ts');
    const root = dom.window.document.getElementById('root');
    const dispose = mountLogin(root);

    // Enter 4 PIN digits.
    for (const d of ['1', '2', '3', '4']) {
      root.querySelector(`[data-digit="${d}"]`).click();
    }
    assert.equal(root.querySelector('.login__slots').getAttribute('aria-label'), '4 digits entered');

    // pointerdown on [data-back] starts the hold timer; pointercancel must clear it so the PIN survives.
    const backBtn = root.querySelector('[data-back]');
    backBtn.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    assert.equal(timers.size, 1, 'long-press should arm the hold timer');
    backBtn.dispatchEvent(new dom.window.Event('pointercancel', { bubbles: true }));
    assert.equal(timers.size, 0, 'pointercancel should clear the hold timer');
    for (const fn of [...timers.values()]) fn();
    assert.equal(root.querySelector('.login__slots').getAttribute('aria-label'), '4 digits entered');

    // Start an in-flight verifyStaff call, dispose the login view, then resolve the call late.
    root.querySelector('[data-submit]').click();
    assert.equal(typeof resolveVerify, 'function', 'submit should invoke verifyStaff');
    const htmlBeforeDispose = root.innerHTML;
    dispose();
    resolveVerify({ success: true, username: 'admin', role: 'admin', customToken: 'tok-123' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    assert.equal(signInCalls, 0, 'disposed login must not call signInWithToken on late verifyStaff response');
    assert.equal(snackCalls, 0, 'disposed login must not show a welcome snack on late response');
    assert.equal(root.innerHTML, htmlBeforeDispose, 'disposed login must not re-render in finally');
  } finally {
    hooks.deregister();
    delete globalThis.__loginStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.clearTimeout = prevClearTimeout;
  }
});

test('map loadMaps times out cleanly', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const mapSrc = readFileSync(join(root, 'app/src/pages/kiosk/map.astro'), 'utf8');
  assert.match(mapSrc, /const MAPS_LOAD_TIMEOUT_MS = 10_000;/);
  assert.match(mapSrc, /reject\(new Error\('Google Maps load timed out'\)\)/);
  assert.match(mapSrc, /if \(degraded\) return;/);
});

test('showDialog tracks open modals and closeAllDialogs removes them on teardown', async () => {
  const { showDialog, closeAllDialogs } = await import('../../app/src/staff/ui.ts');
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const prevDocument = globalThis.document;
  const origCreate = dom.window.document.createElement.bind(dom.window.document);
  dom.window.document.createElement = (tag, opts) => {
    const el = origCreate(tag, opts);
    if (tag.toLowerCase() === 'dialog') {
      el.open = false;
      el.showModal = () => { el.open = true; };
      el.close = () => {
        if (!el.open) return;
        el.open = false;
        el.dispatchEvent(new dom.window.Event('close'));
      };
    }
    return el;
  };
  globalThis.document = dom.window.document;
  try {
    const d1 = showDialog('<p>Order history</p>', 'osheet');
    const d2 = showDialog('<p>Cancel order</p>', 'sdialog');
    assert.equal(dom.window.document.querySelectorAll('dialog').length, 2);
    assert.equal(d1.open, true);
    assert.equal(d2.open, true);

    closeAllDialogs();
    assert.equal(d1.open, false);
    assert.equal(d2.open, false);
    assert.equal(dom.window.document.querySelectorAll('dialog').length, 0);
  } finally {
    globalThis.document = prevDocument;
    dom.window.close();
  }
});

test('closeAllDialogs closes the fee sheet and resolves it null so teardown cannot orphan it', async () => {
  const { closeAllDialogs } = await import('../../app/src/staff/ui.ts');
  const { openFeeSheet, closeFeeSheet } = await import('../../app/src/kiosk/fee-sheet.ts');
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const prevDocument = globalThis.document;
  const origCreate = dom.window.document.createElement.bind(dom.window.document);
  dom.window.document.createElement = (tag, opts) => {
    const el = origCreate(tag, opts);
    if (tag.toLowerCase() === 'dialog') {
      el.open = false;
      el.showModal = () => { el.open = true; };
      el.close = () => {
        if (!el.open) return;
        el.open = false;
        el.dispatchEvent(new dom.window.Event('close'));
      };
    }
    return el;
  };
  globalThis.document = dom.window.document;
  try {
    const pending = openFeeSheet({ fees: [{ label: 'Lunch box', amount: 10 }], baseTotal: 100 });
    assert.equal(dom.window.document.querySelectorAll('dialog').length, 1);
    closeAllDialogs();
    assert.equal(await pending, null, 'teardown resolves the sheet as backed out');
    assert.equal(dom.window.document.querySelectorAll('dialog').length, 0, 'dialog removed from the document');
    closeFeeSheet();
    const second = openFeeSheet({ fees: [], baseTotal: 0 });
    closeFeeSheet();
    closeFeeSheet();
    assert.equal(await second, null, 'closeFeeSheet is idempotent');
    assert.equal(dom.window.document.querySelectorAll('dialog').length, 0);
  } finally {
    closeFeeSheet();
    globalThis.document = prevDocument;
    dom.window.close();
  }
});

test('staffNav renders all five workspace links with active aria-current and role badge', async () => {
  const { staffNav, STAFF_NAV_ITEMS } = await import('../../app/src/staff/nav.ts');
  const dom = new JSDOM(`<!doctype html><div id="root">${staffNav('menu', { username: 'admin', role: 'admin', isAdmin: true })}</div>`);
  try {
    const doc = dom.window.document;
    const links = [...doc.querySelectorAll('.snav__link')];
    assert.equal(links.length, STAFF_NAV_ITEMS.length);
    const activeLinks = links.filter((el) => el.getAttribute('aria-current') === 'page');
    assert.equal(activeLinks.length, 1);
    assert.equal(activeLinks[0].getAttribute('href'), '/staff/menu/');
    assert.ok(activeLinks[0].classList.contains('is-active'));
    assert.equal(doc.querySelector('.snav__role')?.textContent?.trim(), 'ADMIN');
    assert.equal(doc.querySelector('.snav__pos')?.getAttribute('href'), '/kiosk/menu/');
    assert.ok(doc.querySelector('button[data-snav="report"]'));
    assert.ok(doc.querySelector('button[data-snav="logout"]'));

    const staffDom = new JSDOM(`<!doctype html><div>${staffNav('kds', { username: 'cashier', role: 'staff', isAdmin: false })}</div>`);
    try {
      assert.equal(staffDom.window.document.querySelector('.snav__role')?.textContent?.trim(), 'STAFF');
      assert.equal(staffDom.window.document.querySelector('.snav__link[aria-current="page"]')?.getAttribute('href'), '/staff/kds/');
    } finally {
      staffDom.window.close();
    }
  } finally {
    dom.window.close();
  }
});

test('bindStaffNav guards duplicate report sends, preserves focus, logs out, and cleans up on dispose', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://luna.test/staff/menu' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;

  let resolveReport;
  let reportCalls = 0;
  let logoutCalls = 0;
  let cartCleared = 0;
  const navigated = [];
  const snacks = [];
  globalThis.__navStubs = {
    callFn: () => {
      reportCalls++;
      return new Promise((r) => { resolveReport = r; });
    },
    logout: async () => { logoutCalls++; },
    clearCart: () => { cartCleared++; },
    go: (p) => { navigated.push(p); },
    snack: (msg, opts) => { snacks.push({ msg, opts }); },
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/nav.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://nav-firebase', shortCircuit: true };
        if (specifier === '../kiosk/cart.ts') return { url: 'stub://nav-cart', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://nav-snack', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://nav-session', shortCircuit: true };
        if (specifier === './ui.ts') return { url: 'stub://nav-ui', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://nav-firebase') return { format: 'module', source: 'export const callFn = (...a) => globalThis.__navStubs.callFn(...a);', shortCircuit: true };
      if (url === 'stub://nav-cart') return { format: 'module', source: 'export const cart = { clear: () => globalThis.__navStubs.clearCart() };', shortCircuit: true };
      if (url === 'stub://nav-snack') return { format: 'module', source: 'export const snack = (...a) => globalThis.__navStubs.snack(...a);', shortCircuit: true };
      if (url === 'stub://nav-session') return { format: 'module', source: 'export const fnError = () => null; export const isAuthCode = () => false; export const logout = () => globalThis.__navStubs.logout();', shortCircuit: true };
      if (url === 'stub://nav-ui') return { format: 'module', source: 'export const ERROR="#B3261E", SUCCESS="#1E7A3C", WARNING="#B45309"; export const esc = (s) => String(s ?? ""); export const icon = (n) => `<span>${n}</span>`; export const go = (p) => globalThis.__navStubs.go(p);', shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  try {
    const { staffNav, bindStaffNav } = await import(`../../app/src/staff/nav.ts?t=${Date.now()}`);
    const root = dom.window.document.getElementById('root');
    root.innerHTML = staffNav('menu', { username: 'admin', role: 'admin', isAdmin: true });
    const dispose = bindStaffNav(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));

    const reportBtn = root.querySelector('button[data-snav="report"]');
    reportBtn.focus();
    reportBtn.click();
    reportBtn.click();
    assert.equal(reportCalls, 1, 'duplicate clicks while sending are ignored');
    assert.equal(reportBtn.getAttribute('aria-busy'), 'true');
    assert.equal(reportBtn.getAttribute('aria-disabled'), 'true');
    assert.equal(dom.window.document.activeElement, reportBtn, 'button keeps focus while busy');
    assert.match(root.querySelector('[data-snav-live]')?.textContent ?? '', /Sending daily summary/);

    resolveReport({ success: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(reportBtn.getAttribute('aria-busy'), null);
    assert.equal(reportBtn.getAttribute('aria-disabled'), null);
    assert.equal(snacks.length, 1);

    root.querySelector('button[data-snav="logout"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cartCleared, 1);
    assert.equal(logoutCalls, 1);
    assert.deepEqual(navigated, ['/']);

    dispose();
    reportBtn.click();
    assert.equal(reportCalls, 1, 'disposed listener ignores clicks');
  } finally {
    hooks.deregister();
    delete globalThis.__navStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    dom.window.close();
  }
});

test('mountAnalytics and mountLifetime render unified staff nav and active report range tab', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="a"></div><div id="b"></div></body></html>', { url: 'https://luna.test/staff/analytics' });
  Object.defineProperty(dom.window.document, 'fonts', { value: { ready: Promise.resolve() }, configurable: true });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  const prevAdd = globalThis.addEventListener;
  const prevRem = globalThis.removeEventListener;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/reports.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://rep-firebase', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://rep-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://rep-firebase') return { format: 'module', source: 'export const callFn = async () => ({ success: true, totalRevenue: 0, orderCount: 0, averageOrderValue: 0 });', shortCircuit: true };
      if (url === 'stub://rep-session') return { format: 'module', source: 'export const staffErrorMessage = (_e, p) => p; export const fnError = () => null; export const isAuthCode = () => false; export const logout = async () => {};', shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  try {
    const { mountAnalytics, mountLifetime } = await import(`../../app/src/staff/reports.ts?t=${Date.now()}`);
    const staff = () => ({ username: 'admin', role: 'admin', isAdmin: true });
    const a = dom.window.document.getElementById('a');
    const b = dom.window.document.getElementById('b');
    const disposeA = mountAnalytics(a, staff);
    const disposeB = mountLifetime(b, staff);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(a.querySelector('.rtabs__tab[aria-current="page"]')?.getAttribute('href'), '/staff/analytics/');
    assert.equal(b.querySelector('.rtabs__tab[aria-current="page"]')?.getAttribute('href'), '/staff/lifetime/');
    assert.equal(a.querySelector('.snav__link[aria-current="page"]')?.getAttribute('href'), '/staff/analytics/');
    assert.equal(b.querySelector('.snav__link[aria-current="page"]')?.getAttribute('href'), '/staff/analytics/');
    disposeA();
    disposeB();
  } finally {
    hooks.deregister();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRem;
    dom.window.close();
  }
});

test('mountDashboard preserves focus and clears live Daily Summary button when fetchData resolves mid-send', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://luna.test/staff/dashboard' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  const prevAdd = globalThis.addEventListener;
  const prevRem = globalThis.removeEventListener;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

  let resolveAnalytics;
  let resolveReport;
  let reportCalls = 0;
  globalThis.__dashRaceStubs = {
    callFn: (name) => {
      if (name === 'getSalesAnalytics') return new Promise((r) => { resolveAnalytics = r; });
      if (name === 'getActiveOrders') return Promise.resolve({ success: true, orders: [] });
      if (name === 'triggerManualReport') {
        reportCalls++;
        return new Promise((r) => { resolveReport = r; });
      }
      return Promise.resolve({ success: true });
    },
    snack: () => {},
  };

  const nonce = `race=${Date.now()}-${Math.random()}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/dashboard.ts') && specifier === './nav.ts') {
        const resolved = nextResolve(specifier, context);
        return { ...resolved, url: `${resolved.url}?${nonce}`, shortCircuit: true };
      }
      if (context.parentURL?.includes('app/src/staff/dashboard.ts') || context.parentURL?.includes('app/src/staff/nav.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://dash-race-firebase', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://dash-race-snack', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://dash-race-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://dash-race-firebase') return { format: 'module', source: 'export const callFn = (...a) => globalThis.__dashRaceStubs.callFn(...a);', shortCircuit: true };
      if (url === 'stub://dash-race-snack') return { format: 'module', source: 'export const snack = (...a) => globalThis.__dashRaceStubs.snack(...a);', shortCircuit: true };
      if (url === 'stub://dash-race-session') return { format: 'module', source: 'export const fnError = () => null; export const isAuthCode = () => false; export const isAuthErrorText = () => false; export const staffErrorMessage = (_e, p) => p; export const logout = async () => {};', shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  try {
    const { mountDashboard } = await import(`../../app/src/staff/dashboard.ts?${nonce}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountDashboard(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));

    const firstBtn = root.querySelector('button[data-act="telegram"]');
    firstBtn.focus();
    firstBtn.click();
    assert.equal(reportCalls, 1);

    // Cross-control tap on the top nav Telegram button is ignored while in flight (F8).
    root.querySelector('button[data-snav="report"]').click();
    assert.equal(reportCalls, 1, 'shared guard blocks cross-control duplicate send');

    // Dashboard fetchData resolves mid-send, replacing [data-dash] innerHTML.
    resolveAnalytics({ success: true, totalRevenue: 500, orderCount: 2, averageOrderValue: 250, totalItemsSold: 4 });
    await new Promise((r) => setTimeout(r, 20));

    const liveBtn = root.querySelector('button[data-act="telegram"]');
    assert.equal(dom.window.document.activeElement, liveBtn, 'focus is restored to the live Daily Summary button after re-render');
    assert.equal(liveBtn.getAttribute('aria-busy'), 'true');

    // Now the Telegram report settles: the live button must clear and accept a new click.
    resolveReport({ success: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(liveBtn.getAttribute('aria-busy'), null);
    assert.equal(liveBtn.getAttribute('aria-disabled'), null);
    assert.equal(liveBtn.querySelector('.daction__title')?.textContent, 'Daily Summary');

    liveBtn.click();
    assert.equal(reportCalls, 2, 'live Daily Summary button is clickable again after completion');
    resolveReport({ success: true });
    await new Promise((r) => setTimeout(r, 20));
    dispose();
  } finally {
    hooks.deregister();
    delete globalThis.__dashRaceStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRem;
    dom.window.close();
  }
});

test('payment exception tiles normalize the DTO and render the queue line', async () => {
  const { paymentExceptionTile, paymentExceptionLine } = await import('../../app/src/staff/dashboard.ts');
  const { localStamp } = await import('../../app/src/kiosk/order.ts');

  const tile = paymentExceptionTile({
    id: 'cs_1', sessionId: 'cs_1', orderDocId: 'ord_1', referenceNumber: 'LU-1',
    paidCentavos: 9900, expectedCentavos: 12000, reason: 'amount_mismatch', lastSeenAt: '2026-12-10T01:00:00.000Z',
  });
  assert.deepEqual(tile, {
    id: 'cs_1', sessionId: 'cs_1', orderDocId: 'ord_1', referenceNumber: 'LU-1',
    paidCentavos: 9900, expectedCentavos: 12000, reason: 'amount_mismatch',
    lastSeenAt: localStamp(new Date('2026-12-10T01:00:00.000Z')),
  });
  assert.equal(
    paymentExceptionLine(tile),
    'amount_mismatch · paid ₱99.00 · expected ₱120.00 · ref LU-1 · session cs_1',
  );

  const sparse = paymentExceptionTile({ id: 'cs_2', sessionId: 'cs_2', paidCentavos: 'oops', reason: '' });
  assert.equal(sparse.paidCentavos, null);
  assert.equal(sparse.expectedCentavos, null);
  assert.equal(paymentExceptionLine(sparse), 'unattached payment · paid — · session cs_2');
});

test('dashboard-resolved exception enters the Payments RESOLVED cache with a RESOLVED status', async () => {
  const { paymentExceptionTile, resolvedExceptionForCache } = await import('../../app/src/staff/dashboard.ts');
  const { renderExceptionCard } = await import('../../app/src/staff/payments.ts');

  const tile = paymentExceptionTile({
    id: 'cs_1', sessionId: 'cs_1', orderDocId: 'ord_1', referenceNumber: 'LU-1',
    paidCentavos: 9900, expectedCentavos: 12000, reason: 'amount_mismatch', lastSeenAt: '2026-12-10T01:00:00.000Z',
  });
  const cached = resolvedExceptionForCache(tile);
  assert.equal(cached.status, 'RESOLVED');
  assert.equal(cached.paymentId, '');
  assert.equal(cached.source, '');
  assert.equal(cached.expireAt, '');

  const html = renderExceptionCard(cached);
  assert.match(html, /spay-tag--resolved/);
  assert.match(html, />Resolved</);
  assert.doesNotMatch(html, /data-act="resolve"/, 'a just-resolved payment must not paint a live resolve button');
});

test('gcash guards header back while verifying and gate closes dialogs on teardown', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const gateSrc = readFileSync(join(root, 'app/src/staff/gate.ts'), 'utf8');
  assert.match(gateSrc, /closeAllDialogs\(\);/);

  const gcashSrc = readFileSync(join(root, 'app/src/pages/kiosk/gcash.astro'), 'utf8');
  // Structural pins: the cancel action is verify-first (M-1) and setVerifying
  // must keep disabling every [data-cancel] button while a verify runs, so a
  // second tap cannot convert a possibly-paid order mid-check.
  assert.match(gcashSrc, /async function cancelAfterVerify\(p: PendingPayment\) \{\s*if \(verifying \|\| paymentReview\) return;/);
  assert.match(gcashSrc, /document\.querySelectorAll<HTMLButtonElement>\('\[data-cancel\]'\)\.forEach\(\(b\) => \{\s*b\.disabled = on;\s*\}\);/);
});

test('registerStaffServiceWorker registers immediately when document is already complete', async () => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/gate.ts') && specifier === './session.ts') {
        return { url: 'stub://gate-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://gate-session') {
        return {
          format: 'module',
          source: 'export const currentStaff = () => null; export const cachedStaff = () => null; export const watchStaff = () => () => {};',
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const { registerStaffServiceWorker } = await import('../../app/src/staff/gate.ts');
    const calls = [];
    const fakeNav = {
      serviceWorker: {
        register: (url, opts) => {
          calls.push({ url, opts });
          return Promise.resolve();
        },
      },
    };
    let loadHandler = null;
    const fakeWin = {
      addEventListener(type, fn, opts) {
        assert.equal(type, 'load');
        assert.deepEqual(opts, { once: true });
        loadHandler = fn;
      },
    };

    // Already loaded: must register immediately without waiting for a load event that already fired.
    assert.equal(registerStaffServiceWorker(fakeWin, { readyState: 'complete' }, fakeNav), true);
    assert.deepEqual(calls, [{ url: '/staff/sw.js', opts: { scope: '/staff/' } }]);
    assert.equal(loadHandler, null);

    // Still loading: defers until window load fires once.
    calls.length = 0;
    assert.equal(registerStaffServiceWorker(fakeWin, { readyState: 'interactive' }, fakeNav), true);
    assert.equal(calls.length, 0);
    assert.equal(typeof loadHandler, 'function');
    loadHandler();
    assert.deepEqual(calls, [{ url: '/staff/sw.js', opts: { scope: '/staff/' } }]);

    // Missing serviceWorker support: returns false without throwing.
    assert.equal(registerStaffServiceWorker(fakeWin, { readyState: 'complete' }, {}), false);
  } finally {
    hooks.deregister();
  }
});

test('gate leaveScreen clears the POS cart and checkout draft on forced expiry (F11)', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/',
  });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    sessionStorage: globalThis.sessionStorage,
    localStorage: globalThis.localStorage,
    CustomEvent: globalThis.CustomEvent,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CustomEvent = dom.window.CustomEvent;

  const log = [];
  let emit = () => {};
  globalThis.__gateStubs = {
    log,
    cached: () => ({ username: 'admin', role: 'admin' }),
    watch(fn) { emit = fn; return () => {}; },
  };
  const stub = (url, source) => ({ url, source, format: 'module', shortCircuit: true });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!context.parentURL?.includes('app/src/staff/gate.ts')) return nextResolve(specifier, context);
      const map = {
        '../kiosk/staff-hint.ts': 'stub://f11-hint',
        './cache.ts': 'stub://f11-cache',
        './login.ts': 'stub://f11-login',
        './nav.ts': 'stub://f11-nav',
        './router.ts': 'stub://f11-router',
        './session.ts': 'stub://f11-session',
        './ui.ts': 'stub://f11-ui',
      };
      return map[specifier] ? { url: map[specifier], shortCircuit: true } : nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://f11-hint') return stub(url, 'export const hasStoredStaffUser = () => Promise.resolve(true);');
      if (url === 'stub://f11-cache') return stub(url, 'export const clearStaffCaches = () => globalThis.__gateStubs.log.push("clear");');
      if (url === 'stub://f11-login') return stub(url, 'export const mountLogin = () => { globalThis.__gateStubs.log.push("login"); return () => {}; };');
      if (url === 'stub://f11-nav') return stub(url, 'export const syncStaffRole = () => {};');
      if (url === 'stub://f11-router') {
        return stub(url, 'export const startRouter = () => globalThis.__gateStubs.log.push("start"); export const stopRouter = () => globalThis.__gateStubs.log.push("stop");');
      }
      if (url === 'stub://f11-session') {
        return stub(url, 'export const cachedStaff = () => globalThis.__gateStubs.cached(); export const currentStaff = () => globalThis.__gateStubs.cached(); export const watchStaff = (fn) => { globalThis.__gateStubs.watch(fn); return () => {}; };');
      }
      if (url === 'stub://f11-ui') return stub(url, 'export const closeAllDialogs = () => {};');
      return nextLoad(url, context);
    },
  });
  try {
    const { cart } = await import('../../app/src/kiosk/cart.ts');
    const { DRAFT, PENDING, save } = await import('../../app/src/kiosk/handoff.ts');
    cart.add({ id: 'x1', name: 'Test Item', emoji: '', imageUrl: '', variant: '', price: 50, quantity: 1 });
    save(DRAFT, { name: 'Left Behind', phone: '09170000000' });
    save(PENDING, { orderId: 'leftover' });
    assert.equal(cart.totalCount(), 1);
    assert.ok(dom.window.sessionStorage.getItem(DRAFT));

    const { gate } = await import(`../../app/src/staff/gate.ts?f11=${Date.now()}`);
    const root = dom.window.document.getElementById('root');
    gate(root);
    assert.equal(cart.totalCount(), 1, 'mounting the gate must not clear an in-progress cart');

    // Establish the screen first: only a real screen→login transition
    // (forced expiry) drops the customer handoffs (B1).
    emit({ username: 'admin', role: 'admin' });
    emit(null);
    assert.equal(cart.totalCount(), 0, 'forced expiry must clear the cart');
    assert.equal(dom.window.sessionStorage.getItem(DRAFT), null, 'forced expiry must clear the checkout draft');
    assert.equal(dom.window.localStorage.getItem(PENDING), null, 'forced expiry must clear the pending handoff (durable store)');
    assert.equal(dom.window.sessionStorage.getItem(PENDING), null, 'forced expiry must clear any legacy session pending copy');
  } finally {
    hooks.deregister();
    delete globalThis.__gateStubs;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.sessionStorage = prev.sessionStorage;
    if (prev.localStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev.localStorage;
    globalThis.CustomEvent = prev.CustomEvent;
    dom.window.close();
  }
});

test('gate cold signed-out arrival keeps a customer receipt and pending handoff (B1)', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/',
  });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    sessionStorage: globalThis.sessionStorage,
    localStorage: globalThis.localStorage,
    CustomEvent: globalThis.CustomEvent,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.CustomEvent = dom.window.CustomEvent;

  const log = [];
  let emit = () => {};
  globalThis.__gateStubs = {
    log,
    cached: () => null,
    watch(fn) { emit = fn; return () => {}; },
  };
  const stub = (url, source) => ({ url, source, format: 'module', shortCircuit: true });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!context.parentURL?.includes('app/src/staff/gate.ts')) return nextResolve(specifier, context);
      const map = {
        '../kiosk/staff-hint.ts': 'stub://b1-hint',
        './cache.ts': 'stub://b1-cache',
        './login.ts': 'stub://b1-login',
        './nav.ts': 'stub://b1-nav',
        './router.ts': 'stub://b1-router',
        './session.ts': 'stub://b1-session',
        './ui.ts': 'stub://b1-ui',
      };
      return map[specifier] ? { url: map[specifier], shortCircuit: true } : nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://b1-hint') return stub(url, 'export const hasStoredStaffUser = () => Promise.resolve(false);');
      if (url === 'stub://b1-cache') return stub(url, 'export const clearStaffCaches = () => globalThis.__gateStubs.log.push("clear");');
      if (url === 'stub://b1-login') return stub(url, 'export const mountLogin = () => { globalThis.__gateStubs.log.push("login"); return () => {}; };');
      if (url === 'stub://b1-nav') return stub(url, 'export const syncStaffRole = () => {};');
      if (url === 'stub://b1-router') {
        return stub(url, 'export const startRouter = () => globalThis.__gateStubs.log.push("start"); export const stopRouter = () => globalThis.__gateStubs.log.push("stop");');
      }
      if (url === 'stub://b1-session') {
        return stub(url, 'export const cachedStaff = () => globalThis.__gateStubs.cached(); export const currentStaff = () => globalThis.__gateStubs.cached(); export const watchStaff = (fn) => { globalThis.__gateStubs.watch(fn); return () => {}; };');
      }
      if (url === 'stub://b1-ui') return stub(url, 'export const closeAllDialogs = () => {};');
      return nextLoad(url, context);
    },
  });
  try {
    const { cart } = await import('../../app/src/kiosk/cart.ts');
    const { DRAFT, PENDING, RECEIPT, save } = await import('../../app/src/kiosk/handoff.ts');
    cart.add({ id: 'x2', name: 'Customer Item', emoji: '', imageUrl: '', variant: '', price: 60, quantity: 1 });
    save(DRAFT, { name: 'Customer', phone: '09170000001' });
    save(PENDING, { orderId: 'customer-pending' });
    save(RECEIPT, { orderNumber: 'LU-CUSTOMER-1' });
    assert.equal(cart.totalCount(), 1);
    assert.ok(dom.window.localStorage.getItem(PENDING));
    assert.ok(dom.window.localStorage.getItem(RECEIPT));

    const { gate } = await import(`../../app/src/staff/gate.ts?b1=${Date.now()}`);
    const root = dom.window.document.getElementById('root');
    gate(root);
    // The stored-user hint resolves first and paints login from `shown === null`.
    await new Promise((r) => setTimeout(r, 20));
    emit(null);
    // D6: a cold arrival still clears the previous operator's POS cart,
    // checkout draft and staff caches — only the customer's durable
    // receipt/GCash handoffs survive (B1).
    assert.equal(cart.totalCount(), 0, 'cold arrival must clear a leftover POS cart');
    assert.equal(dom.window.sessionStorage.getItem(DRAFT), null, 'cold arrival must clear a leftover checkout draft');
    assert.ok(dom.window.localStorage.getItem(PENDING), 'cold arrival must keep the GCash pending handoff');
    assert.ok(dom.window.localStorage.getItem(RECEIPT), 'cold arrival must keep the durable receipt');
  } finally {
    hooks.deregister();
    delete globalThis.__gateStubs;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.sessionStorage = prev.sessionStorage;
    if (prev.localStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev.localStorage;
    globalThis.CustomEvent = prev.CustomEvent;
    dom.window.close();
  }
});

test('mountLogin clears submitted password from DOM even on successful verification', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/',
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  globalThis.__loginStubs = {
    callFn: async () => ({ success: true, username: 'admin', role: 'admin', customToken: 'tok-ok' }),
    signInWithToken: async () => {},
    snack: () => {},
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/login.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://login-firebase', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://login-session', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://login-snackbar', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://login-firebase') {
        return {
          format: 'module',
          source: 'export const callFn = (...args) => globalThis.__loginStubs.callFn(...args);',
          shortCircuit: true,
        };
      }
      if (url === 'stub://login-session') {
        return {
          format: 'module',
          source: 'export const fnError = () => null; export const signInWithToken = (...args) => globalThis.__loginStubs.signInWithToken(...args);',
          shortCircuit: true,
        };
      }
      if (url === 'stub://login-snackbar') {
        return {
          format: 'module',
          source: 'export const snack = (...args) => globalThis.__loginStubs.snack(...args);',
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { mountLogin } = await import('../../app/src/staff/login.ts');
    const root = dom.window.document.getElementById('root');
    const dispose = mountLogin(root);
    try {
      root.querySelector('[data-mode="password"]').click();
      const userInput = root.querySelector('input[name="user"]');
      const passInput = root.querySelector('input[name="pass"]');
      userInput.value = 'admin';
      passInput.value = 'TopSecret123';
      root.querySelector('form[data-form]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      const rerenderedPass = root.querySelector('input[name="pass"]');
      assert.ok(rerenderedPass instanceof dom.window.HTMLInputElement, 'password input must remain rendered');
      assert.equal(rerenderedPass.value, '', 'submitted password must not be re-rendered into DOM');
    } finally {
      dispose();
    }
  } finally {
    hooks.deregister();
    delete globalThis.__loginStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    dom.window.close();
  }
});

test('disposePendingLookups clears timers and aborts controllers, and kds locks actions on auth halt', async () => {
  const { disposePendingLookups } = await import('../../app/src/kiosk/geo.ts');
  const cleared = [];
  const searchAbort = new AbortController();
  const reverseAbort = new AbortController();
  const state = {
    searchTimer: 101,
    addressTimer: 202,
    searchAbort,
    reverseAbort,
  };
  disposePendingLookups(state, (id) => cleared.push(id));
  assert.deepEqual(cleared, [101, 202]);
  assert.equal(state.searchTimer, 0);
  assert.equal(state.addressTimer, 0);
  assert.equal(searchAbort.signal.aborted, true);
  assert.equal(reverseAbort.signal.aborted, true);
  assert.equal(state.searchAbort, null);
  assert.equal(state.reverseAbort, null);

  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const kdsSrc = readFileSync(join(root, 'app/src/staff/kds.ts'), 'utf8');
  const kdsViewSrc = readFileSync(join(root, 'app/src/staff/kds-view.ts'), 'utf8');
  assert.match(kdsSrc, /snap\.loading \|\| snap\.authHalted \? ' disabled' : ''/);
  assert.match(kdsViewSrc, /const locked = busy \|\| ctx\.authHalted;/);
  assert.match(kdsSrc, /snap\.authHalted \? '' : '<button type="button" class="kerr__btn" data-act="retry">RETRY<\/button>'/);

  const mapSrc = readFileSync(join(root, 'app/src/pages/kiosk/map.astro'), 'utf8');
  assert.match(mapSrc, /window\.addEventListener\('pagehide',[\s\S]*?disposePendingLookups/);
});

test('mountDashboard logs out instead of opening stale order sheet on expanded-fetch auth error', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/dashboard',
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevAddEventListener = globalThis.addEventListener;
  const prevRemoveEventListener = globalThis.removeEventListener;
  const prevRequestAnimationFrame = globalThis.requestAnimationFrame;
  const prevCancelAnimationFrame = globalThis.cancelAnimationFrame;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.requestAnimationFrame = (cb) => dom.window.setTimeout(cb, 0);
  globalThis.cancelAnimationFrame = (id) => dom.window.clearTimeout(id);
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);

  dom.window.HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  dom.window.HTMLDialogElement.prototype.close = function close() {
    this.open = false;
    this.dispatchEvent(new dom.window.Event('close'));
  };

  let logoutCalls = 0;
  let activeOrdersCalls = 0;
  const tenOrders = Array.from({ length: 10 }, (_, i) => ({
    id: `ord_${i}`,
    orderNumber: `LU-00${i}`,
    customerName: `Guest ${i}`,
    type: 'Pickup',
    total: 99,
    timestamp: new Date().toISOString(),
    status: 'Pending',
  }));

  globalThis.__dashStubs = {
    callFn: async (name) => {
      if (name === 'getSalesAnalytics') {
        return { success: true, totalRevenue: 990, orderCount: 10, averageOrderValue: 99, totalItemsSold: 10 };
      }
      if (name === 'getActiveOrders') {
        activeOrdersCalls++;
        if (activeOrdersCalls === 1) return { success: true, orders: tenOrders };
        throw { code: 'functions/unauthenticated', message: 'Sign in required' };
      }
      return { success: true };
    },
    logout: async () => { logoutCalls++; },
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../kiosk/firebase.ts') return { url: 'stub://dash-firebase', shortCircuit: true };
      if (specifier === './session.ts') return { url: 'stub://dash-session', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://dash-firebase') {
        return {
          format: 'module',
          source: 'export const callFn = (...args) => globalThis.__dashStubs.callFn(...args);',
          shortCircuit: true,
        };
      }
      if (url === 'stub://dash-session') {
        return {
          format: 'module',
          source: `export const fnError = (e) => e && typeof e === 'object' && 'code' in e ? { code: String(e.code).replace(/^functions\\//, ''), message: String(e.message || e.code) } : null;
export const isAuthCode = (code) => code === 'unauthenticated' || code === 'permission-denied';
export const isAuthErrorText = () => false;
export const logout = (...args) => globalThis.__dashStubs.logout(...args);
export const staffErrorMessage = () => 'err';`,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { mountDashboard } = await import(`../../app/src/staff/dashboard.ts?test=${Date.now()}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountDashboard(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    try {
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      root.querySelector('button[data-act="history"]').click();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      assert.equal(logoutCalls, 1, 'auth error during expanded history fetch must trigger logout');
      assert.equal(dom.window.document.querySelector('dialog.osheet'), null, 'stale order sheet must not open after auth failure');
    } finally {
      dispose();
    }
  } finally {
    hooks.deregister();
    delete globalThis.__dashStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.addEventListener = prevAddEventListener;
    globalThis.removeEventListener = prevRemoveEventListener;
    globalThis.requestAnimationFrame = prevRequestAnimationFrame;
    globalThis.cancelAnimationFrame = prevCancelAnimationFrame;
    globalThis.getComputedStyle = prevGetComputedStyle;
    dom.window.close();
  }
});

test('watchInactivity ignores duplicate warn while dialog is open without throwing', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://lunabitesanddelights.web.app/kiosk/menu',
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevSessionStorage = globalThis.sessionStorage;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.sessionStorage = dom.window.sessionStorage;

  let showModalCalls = 0;
  dom.window.HTMLDialogElement.prototype.showModal = function showModal() {
    if (this.open) throw new dom.window.DOMException('Already open', 'InvalidStateError');
    this.open = true;
    showModalCalls++;
  };
  dom.window.HTMLDialogElement.prototype.close = function close() {
    this.open = false;
  };

  try {
    const { watchInactivity } = await import(`../../app/src/kiosk/inactivity.ts?test=${Date.now()}`);
    watchInactivity(20);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(showModalCalls, 1, 'idle dialog should open once');
    const dialog = dom.window.document.querySelector('dialog.idle');
    assert.ok(dialog && dialog.open, 'idle dialog should be open');
    // Triggering pagehide cleans up timers and closes cleanly.
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    assert.equal(dialog.open, false);
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.sessionStorage = prevSessionStorage;
    dom.window.close();
  }
});

test('watchInactivity survives showModal InvalidStateError and retries until the dialog opens', async () => {
  // F6: another modal (fee sheet / item sheet) open when the idle timer
  // fires makes showModal() throw; the watcher must not die — it re-arms a
  // short retry and the prompt appears once the other dialog closes.
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://lunabitesanddelights.web.app/kiosk/menu',
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevSessionStorage = globalThis.sessionStorage;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.sessionStorage = dom.window.sessionStorage;

  let blockModal = true;
  let showModalCalls = 0;
  dom.window.HTMLDialogElement.prototype.showModal = function showModal() {
    showModalCalls++;
    if (blockModal) throw new dom.window.DOMException('Already open', 'InvalidStateError');
    this.open = true;
  };
  dom.window.HTMLDialogElement.prototype.close = function close() {
    this.open = false;
  };

  try {
    const { watchInactivity } = await import(`../../app/src/kiosk/inactivity.ts?modalretry=${Date.now()}`);
    watchInactivity(20);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(showModalCalls >= 1, 'the idle warn attempted showModal');
    const dialog = dom.window.document.querySelector('dialog.idle');
    assert.ok(dialog, 'idle dialog exists');
    assert.equal(dialog.open, false, 'dialog stays closed while another modal blocks it');
    // The other dialog closes; the retry re-arm must open the prompt
    // without any further user activity.
    blockModal = false;
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(dialog.open, true, 'retry re-arm opens the idle prompt after the blocker clears');
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    assert.equal(dialog.open, false);
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.sessionStorage = prevSessionStorage;
    dom.window.close();
  }
});

test('mountDashboard loadExceptions sequence guard drops stale responses (audit 2026-12-13)', async () => {
  // Two overlapping payment-exception loads: the older response must not
  // paint over the newer one. Drive both loads (initial mount + RETRY),
  // resolve the NEWER promise first, then the older one — the DOM must
  // keep showing the newer payload.
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://luna.test/staff/dashboard' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  const prevAdd = globalThis.addEventListener;
  const prevRem = globalThis.removeEventListener;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

  const pending = [];
  let analyticsCalls = 0;
  globalThis.__dashExcStubs = {
    callFn: (name) => {
      if (name === 'getSalesAnalytics') {
        analyticsCalls++;
        return Promise.resolve({ success: true, totalRevenue: 500, orderCount: 2, averageOrderValue: 250, totalItemsSold: 4 });
      }
      if (name === 'getActiveOrders') return Promise.resolve({ success: true, orders: [] });
      if (name === 'getPaymentExceptions') return new Promise((r) => { pending.push(r); });
      return Promise.resolve({ success: true });
    },
    snack: () => {},
  };

  const nonce = `exc=${Date.now()}-${Math.random()}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/dashboard.ts') && specifier === './nav.ts') {
        const resolved = nextResolve(specifier, context);
        return { ...resolved, url: `${resolved.url}?${nonce}`, shortCircuit: true };
      }
      if (context.parentURL?.includes('app/src/staff/dashboard.ts') || context.parentURL?.includes('app/src/staff/nav.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://dash-exc-firebase', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://dash-exc-snack', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://dash-exc-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://dash-exc-firebase') return { format: 'module', source: 'export const callFn = (...a) => globalThis.__dashExcStubs.callFn(...a);', shortCircuit: true };
      if (url === 'stub://dash-exc-snack') return { format: 'module', source: 'export const snack = (...a) => globalThis.__dashExcStubs.snack(...a);', shortCircuit: true };
      if (url === 'stub://dash-exc-session') return { format: 'module', source: 'export const fnError = () => null; export const isAuthCode = () => false; export const isAuthErrorText = () => false; export const staffErrorMessage = (_e, p) => p; export const logout = async () => {};', shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const excTile = (id, sessionId) => ({
    id,
    sessionId,
    orderDocId: 'ord1',
    referenceNumber: 'REF-1',
    paidCentavos: 9900,
    expectedCentavos: 9900,
    reason: 'amount mismatch',
    lastSeenAt: '2026-12-13T10:00:00.000Z',
  });
  try {
    const { mountDashboard } = await import(`../../app/src/staff/dashboard.ts?${nonce}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountDashboard(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    // Mount fires fetchData -> loadExceptions (pending[0], older). Wait for it.
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pending.length, 1, 'initial exceptions load in flight');
    // RETRY: a second fetchData (analytics resolves instantly) -> second
    // loadExceptions (pending[1], newer). Previously the `exceptionsLoading`
    // guard silently no-oped this one; the seq guard lets it run and win.
    root.querySelector('button[data-act="refresh"]')?.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pending.length, 2, 'second exceptions load issued after refresh');

    // Newer response lands first...
    pending[1]({ success: true, exceptions: [excTile('exc-new', 'sess-new')] });
    await new Promise((r) => setTimeout(r, 30));
    assert.match(root.innerHTML, /sess-new/);
    // ...then the older response lands. It must be dropped as stale.
    pending[0]({ success: true, exceptions: [excTile('exc-old', 'sess-old')] });
    await new Promise((r) => setTimeout(r, 30));
    assert.match(root.innerHTML, /sess-new/, 'stale exceptions response must not paint over the newer one');
    assert.doesNotMatch(root.innerHTML, /sess-old/);
    assert.ok(analyticsCalls >= 2, 'refresh re-fetched analytics');
    dispose();
  } finally {
    hooks.disable?.();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRem;
    dom.window.close();
  }
});

test('L1: mountDashboard patches only the exceptions section on exceptions-only updates', async () => {
  // An exceptions-only change (resolve/retry/loading) must NOT rebuild the
  // whole dashboard DOM: the KPI grid node identity must survive, and only
  // the [data-exc-host] section's contents change.
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://luna.test/staff/dashboard' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  const prevAdd = globalThis.addEventListener;
  const prevRem = globalThis.removeEventListener;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

  let excResolve;
  globalThis.__dashL1Stubs = {
    callFn: (name) => {
      if (name === 'getSalesAnalytics') {
        return Promise.resolve({ success: true, totalRevenue: 500, orderCount: 2, averageOrderValue: 250, totalItemsSold: 4 });
      }
      if (name === 'getActiveOrders') return Promise.resolve({ success: true, orders: [] });
      if (name === 'getPaymentExceptions') return new Promise((r) => { excResolve = r; });
      return Promise.resolve({ success: true });
    },
    snack: () => {},
  };

  const nonce = `l1=${Date.now()}-${Math.random()}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/dashboard.ts') && specifier === './nav.ts') {
        const resolved = nextResolve(specifier, context);
        return { ...resolved, url: `${resolved.url}?${nonce}`, shortCircuit: true };
      }
      if (context.parentURL?.includes('app/src/staff/dashboard.ts') || context.parentURL?.includes('app/src/staff/nav.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://dash-l1-firebase', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://dash-l1-snack', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://dash-l1-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://dash-l1-firebase') return { format: 'module', source: 'export const callFn = (...a) => globalThis.__dashL1Stubs.callFn(...a);', shortCircuit: true };
      if (url === 'stub://dash-l1-snack') return { format: 'module', source: 'export const snack = (...a) => globalThis.__dashL1Stubs.snack(...a);', shortCircuit: true };
      if (url === 'stub://dash-l1-session') return { format: 'module', source: 'export const fnError = () => null; export const isAuthCode = () => false; export const isAuthErrorText = () => false; export const staffErrorMessage = (_e, p) => p; export const logout = async () => {};', shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  try {
    const { mountDashboard } = await import(`../../app/src/staff/dashboard.ts?${nonce}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountDashboard(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await new Promise((r) => setTimeout(r, 30));
    const kpiBefore = root.querySelector('.dgrid--kpi');
    assert.ok(kpiBefore, 'KPI grid painted on first render');
    const hostBefore = root.querySelector('[data-exc-host]');
    assert.ok(hostBefore, 'exceptions host exists for in-place patching');

    // Exceptions resolve with one tile: only the host section changes.
    excResolve({
      success: true,
      exceptions: [{
        id: 'exc-l1', sessionId: 'sess-l1', orderDocId: 'ord1', referenceNumber: 'REF-L1',
        paidCentavos: 9900, expectedCentavos: 9900, reason: 'amount mismatch',
        lastSeenAt: '2026-12-13T10:00:00.000Z',
      }],
    });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(root.querySelector('.dgrid--kpi'), kpiBefore, 'KPI DOM node identity survives an exceptions-only update (no full rebuild)');
    assert.equal(root.querySelector('[data-exc-host]'), hostBefore, 'exceptions host node identity survives');
    assert.match(hostBefore.innerHTML, /sess-l1/, 'the patched section shows the new exception');
    dispose();
  } finally {
    hooks.disable?.();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRem;
    delete globalThis.__dashL1Stubs;
    dom.window.close();
  }
});

test('watchInactivity caps the modal-busy retry loop instead of throwing every second forever (audit 2026-12-13)', async () => {
  // Mirror the fake-clock harness in kiosk.test.mjs (real timers + query
  // busted imports leak module state between staff tests). A fee/item
  // sheet left open makes showModal() throw on every retry; the old code
  // re-armed at 1s uncapped. Fire the scheduled retries on the fake clock
  // and assert the attempt count stays bounded under the cap, then that
  // the main idle timer is re-armed (single pending timeout, dialog shut).
  const { JSDOM: JSDOM2 } = await import('jsdom');
  const { watchInactivity } = await import('../../app/src/kiosk/inactivity.ts');
  const dom = new JSDOM2('<!doctype html><html><body></body></html>', { url: 'http://localhost/kiosk/menu' });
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
    if (timeouts.delete(id)) return;
    prevClearTimeout(id);
  };
  globalThis.clearInterval = (id) => {
    if (intervals.delete(id)) return;
    prevClearInterval(id);
  };

  let showModalCalls = 0;
  const origCreate = dom.window.document.createElement.bind(dom.window.document);
  dom.window.document.createElement = (tag, opts) => {
    const el = origCreate(tag, opts);
    if (tag.toLowerCase() === 'dialog') {
      el.open = false;
      el.showModal = () => {
        showModalCalls++;
        throw new Error('InvalidStateError: another dialog is open');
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
    // Fire the idle timeout -> warn throws -> retry #1 scheduled.
    const [idleFn] = [...timeouts.values()];
    timeouts.clear();
    idleFn();
    assert.equal(showModalCalls, 1);
    assert.equal(timeouts.size, 1, 'retry #1 scheduled');
    // Fire retries one by one, recording the pending delay each time.
    // The harness setTimeout ignores delays, so assert on the attempt
    // count instead: with the cap (5 retries) showModal is attempted
    // exactly WARN_RETRY_MAX_ATTEMPTS+1 = 6 times (initial + 5 retries),
    // then the watcher gives up and re-arms the MAIN idle timer — whose
    // firing starts a fresh warn(0) cycle. Stop the loop at the first
    // call beyond 6 (the fresh cycle's first attempt): the cap held iff
    // the 7th call came from a new cycle, i.e. exactly one main timer
    // was pending when it fired. Uncapped old code never re-arms the
    // main timer, so it would sail past 6 with no main-timer boundary.
    let guard = 0;
    let prevCalls = showModalCalls;
    let sawMainRearmBoundary = false;
    while (timeouts.size > 0 && guard < 25) {
      guard++;
      const [fn] = [...timeouts.values()];
      timeouts.clear();
      fn();
      if (showModalCalls === prevCalls + 1 && prevCalls >= 6) {
        sawMainRearmBoundary = true;
        break;
      }
      prevCalls = showModalCalls;
    }
    assert.equal(showModalCalls, 7, `capped cycle makes exactly 6 attempts, then the re-armed main timer fires once more (got ${showModalCalls})`);
    assert.ok(sawMainRearmBoundary, 'after the cap the watcher re-arms the main idle timer instead of looping at 1Hz');
    assert.ok(showModalCalls >= 3, 'retries must still attempt showModal while blocked');
    const dialog = dom.window.document.querySelector('dialog.idle');
    assert.equal(dialog.open, false, 'dialog never opened while blocked');
    assert.equal(timeouts.size, 1, 'fresh cycle retry pending after the main-timer boundary');
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    assert.equal(timeouts.size, 0, 'pagehide clears the re-armed timer');
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.clearInterval = prevClearInterval;
    dom.window.close();
  }
});

test('mountKds cleans up print slip host and body class on teardown before afterprint', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/kds',
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevMatchMedia = globalThis.matchMedia;
  const prevAddEventListener = globalThis.addEventListener;
  const prevRemoveEventListener = globalThis.removeEventListener;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  const fakeMatchMedia = () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  });
  globalThis.matchMedia = fakeMatchMedia;
  dom.window.matchMedia = fakeMatchMedia;
  dom.window.print = () => {};
  dom.window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function close() {
    this.open = false;
    this.dispatchEvent(new dom.window.Event('close'));
  };

  globalThis.__kdsPrintStubs = {
    callFn: async () => ({
      success: true,
      orders: [{
        id: 'ord_p1',
        orderNumber: 'LU-P1',
        customerName: 'Ana',
        type: 'Pickup',
        status: 'Pending',
        total: 99,
        items: [{ name: 'Shawarma Wrap', variant: 'Solo', quantity: 1 }],
        timestamp: new Date().toISOString(),
      }],
    }),
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../kiosk/firebase.ts') return { url: 'stub://kds-print-firebase', shortCircuit: true };
      if (specifier === './chime.ts') return { url: 'stub://kds-print-chime', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://kds-print-firebase') {
        return {
          format: 'module',
          source: `export const callFn = (...args) => globalThis.__kdsPrintStubs.callFn(...args);
export const firebaseDb = () => Promise.reject(new Error('offline'));
export const firebaseAuth = () => Promise.reject(new Error('offline'));`,
          shortCircuit: true,
        };
      }
      if (url === 'stub://kds-print-chime') {
        return {
          format: 'module',
          source: 'export let soundEnabled = false; export const setSound = () => {}; export const playOrderChime = () => {}; export const unlockAudio = () => {};',
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { mountKds } = await import(`../../app/src/staff/kds.ts?test=${Date.now()}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountKds(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await new Promise((r) => setTimeout(r, 30));
    const ticketBtn = root.querySelector('button[data-ticket="ord_p1"]');
    assert.ok(ticketBtn, 'ticket button should render for loaded order');
    ticketBtn.click();
    const printBtn = dom.window.document.querySelector('dialog button[data-print]');
    assert.ok(printBtn, 'print button should render inside ticket dialog');
    printBtn.click();
    assert.equal(dom.window.document.body.classList.contains('is-printing-slip'), true);
    assert.ok(dom.window.document.querySelector('.kslip-print'));
    // Tear down before afterprint fires: print artifacts must be cleaned up immediately.
    dispose();
    assert.equal(dom.window.document.body.classList.contains('is-printing-slip'), false);
    assert.equal(dom.window.document.querySelector('.kslip-print'), null);
  } finally {
    hooks.deregister();
    delete globalThis.__kdsPrintStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.matchMedia = prevMatchMedia;
    globalThis.addEventListener = prevAddEventListener;
    globalThis.removeEventListener = prevRemoveEventListener;
    dom.window.close();
  }
});

/** Mounts the KDS in jsdom with stubbed Firebase/chime modules; `stub.callFn` answers the callables. */
async function mountKdsForTest(stub) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/kds',
  });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    matchMedia: globalThis.matchMedia,
    addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  const fakeMatchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  globalThis.matchMedia = fakeMatchMedia;
  dom.window.matchMedia = fakeMatchMedia;

  globalThis.__kdsFeedStubs = stub;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../kiosk/firebase.ts') return { url: 'stub://kds-feed-firebase', shortCircuit: true };
      if (specifier === './chime.ts') return { url: 'stub://kds-feed-chime', shortCircuit: true };
      if (specifier === 'firebase/firestore' && globalThis.__kdsFeedStubs?.firestore) {
        return { url: 'stub://kds-feed-firestore', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://kds-feed-firebase') {
        return {
          format: 'module',
          source: `export const callFn = (...args) => globalThis.__kdsFeedStubs.callFn(...args);
export const firebaseDb = () => globalThis.__kdsFeedStubs.firestore ? Promise.resolve({}) : Promise.reject(new Error('offline'));
export const firebaseAuth = () => Promise.reject(new Error('offline'));`,
          shortCircuit: true,
        };
      }
      if (url === 'stub://kds-feed-firestore') {
        return {
          format: 'module',
          source: `export const collection = (...args) => globalThis.__kdsFeedStubs.firestore.collection(...args);
export const query = (...args) => globalThis.__kdsFeedStubs.firestore.query(...args);
export const where = (...args) => globalThis.__kdsFeedStubs.firestore.where(...args);
export const orderBy = (...args) => globalThis.__kdsFeedStubs.firestore.orderBy(...args);
export const limit = (...args) => globalThis.__kdsFeedStubs.firestore.limit(...args);
export const Timestamp = globalThis.__kdsFeedStubs.firestore.Timestamp;
export const onSnapshot = (...args) => globalThis.__kdsFeedStubs.firestore.onSnapshot(...args);`,
          shortCircuit: true,
        };
      }
      if (url === 'stub://kds-feed-chime') {
        return {
          format: 'module',
          source: `export let soundEnabled = false;
export const setSound = () => {};
export const unlockAudio = (...args) => globalThis.__kdsFeedStubs.unlockAudio?.(...args);
export const playOrderChime = (...args) => globalThis.__kdsFeedStubs.playOrderChime?.(...args);`,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
  const { mountKds } = await import(`../../app/src/staff/kds.ts?feed=${Date.now()}-${Math.random()}`);
  const root = dom.window.document.getElementById('root');
  const dispose = mountKds(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
  const cleanup = () => {
    dispose();
    hooks.deregister();
    delete globalThis.__kdsFeedStubs;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.matchMedia = prev.matchMedia;
    globalThis.addEventListener = prev.addEventListener;
    globalThis.removeEventListener = prev.removeEventListener;
    dom.window.close();
  };
  return { dom, root, cleanup };
}

const feedOrder = {
  id: 'ord_feed1',
  orderNumber: 'LU-FEED1',
  customerName: 'Ana',
  type: 'Pickup',
  status: 'Pending',
  total: 99,
  items: [{ name: 'Shawarma Wrap', variant: 'Solo', quantity: 1 }],
  timestamp: new Date().toISOString(),
};

test('a live feed update never re-creates the KDS search box (invariant guard)', async () => {
  const stub = {
    callFn: async () => ({ success: true, orders: [feedOrder], scanned: 1, truncated: false }),
  };
  const { dom, root, cleanup } = await mountKdsForTest(stub);
  try {
    await new Promise((r) => setTimeout(r, 60));
    const input = root.querySelector('[data-search]');
    assert.ok(input, 'search box renders');
    input.value = 'shawarma';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    input.focus();
    assert.equal(dom.window.document.activeElement, input);

    // renderAll() runs on every published snapshot. The control bar is built
    // once at mount, so the input must stay the same node or a staffer
    // filtering the board loses focus and cursor position mid-word.
    root.querySelector('[data-act="sync"]').click();
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(root.querySelector('[data-search]'), input, 'the search input must not be re-created');
    assert.equal(input.value, 'shawarma', 'typed text survives the refresh');
    assert.equal(dom.window.document.activeElement, input, 'focus stays in the search box');
  } finally {
    cleanup();
  }
});

test('KDS board patches only changed cards instead of replacing the whole column', async () => {
  const orders = Array.from({ length: 20 }, (_, i) => ({
    ...feedOrder,
    id: `ord_patch_${i}`,
    orderNumber: `LU-PATCH-${i}`,
    status: 'Pending',
  }));
  let call = 0;
  const stub = {
    callFn: async () => {
      call += 1;
      const next = call === 1
        ? orders
        : orders.map((o, i) => (i === 0 ? { ...o, status: 'Preparing' } : o));
      return { success: true, orders: next, scanned: next.length, truncated: false };
    },
  };
  const { root, cleanup } = await mountKdsForTest(stub);
  try {
    await new Promise((r) => setTimeout(r, 80));
    const unchangedBefore = root.querySelector('[data-card-id="ord_patch_1"]');
    assert.ok(unchangedBefore, 'unchanged card rendered');
    root.querySelector('[data-act="sync"]').click();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      root.querySelector('[data-card-id="ord_patch_1"]'),
      unchangedBefore,
      'unchanged card keeps its DOM node across a board update',
    );
    assert.ok(root.querySelector('[data-card-id="ord_patch_0"]'), 'changed card still rendered');
  } finally {
    cleanup();
  }
});

test('KDS keyed patching preserves order, scroll, and focus across reorder/removal/addition and empty transitions', async () => {
  const t = (min) => new Date(Date.UTC(2026, 0, 1, 0, min)).toISOString();
  const a = { ...feedOrder, id: 'ord_a', orderNumber: 'LU-A', status: 'Pending', customerName: 'A', timestamp: t(3) };
  const b = { ...feedOrder, id: 'ord_b', orderNumber: 'LU-B', status: 'Pending', customerName: 'B', timestamp: t(2) };
  const c = { ...feedOrder, id: 'ord_c', orderNumber: 'LU-C', status: 'Pending', customerName: 'C', timestamp: t(1) };
  const d = { ...feedOrder, id: 'ord_d', orderNumber: 'LU-D', status: 'Pending', customerName: 'D', timestamp: t(2) };
  let call = 0;
  const stub = {
    callFn: async () => {
      call += 1;
      if (call === 1) return { success: true, orders: [a, b, c], scanned: 3, truncated: false };
      if (call === 2) return { success: true, orders: [{ ...c, customerName: 'C2', timestamp: t(4) }, a, d], scanned: 3, truncated: false };
      if (call === 3 || call === 4) return { success: true, orders: [], scanned: 0, truncated: false };
      return { success: true, orders: [a], scanned: 1, truncated: false };
    },
  };
  const { dom, root, cleanup } = await mountKdsForTest(stub);
  try {
    await new Promise((r) => setTimeout(r, 80));
    const listEl = root.querySelector('[data-list="Pending"]');
    const cardA = root.querySelector('[data-card-id="ord_a"]');
    const cardC = root.querySelector('[data-card-id="ord_c"]');
    assert.ok(listEl && cardA && cardC, 'initial cards render');
    listEl.scrollTop = 140;
    const checkC = cardC.querySelector('[data-check="ord_c_0"]');
    checkC.focus();
    assert.equal(dom.window.document.activeElement, checkC, 'focused item button starts active');

    root.querySelector('[data-act="sync"]').click();
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(root.querySelector('[data-card-id="ord_b"]'), null, 'removed card is gone');
    assert.equal(root.querySelector('[data-card-id="ord_a"]'), cardA, 'unchanged card keeps its DOM node');
    const cardC2 = root.querySelector('[data-card-id="ord_c"]');
    assert.ok(cardC2 && cardC2 !== cardC, 'changed card is replaced');
    assert.match(cardC2.textContent || '', /C2/, 'changed card paints new content');
    assert.ok(root.querySelector('[data-card-id="ord_d"]'), 'new card is added');
    assert.deepEqual(
      [...root.querySelectorAll('[data-list="Pending"] .klist > [data-card-id]')].map((el) => el.dataset.cardId),
      ['ord_c', 'ord_a', 'ord_d'],
      'DOM order follows the column order',
    );
    assert.equal(root.querySelector('[data-list="Pending"]').scrollTop, 140, 'scroll position is preserved');
    assert.equal(
      dom.window.document.activeElement,
      root.querySelector('[data-card-id="ord_c"] [data-check="ord_c_0"]'),
      'focus follows the replaced card to the same item button',
    );

    root.querySelector('[data-act="sync"]').click();
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(root.querySelector('[data-list="Pending"] .kempty'), 'empty state renders');
    assert.equal(root.querySelector('[data-list="Pending"] .klist'), null, 'stale list is removed');

    root.querySelector('[data-act="sync"]').click();
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(root.querySelector('[data-list="Pending"] .klist'), 'list returns from empty');
    assert.equal(root.querySelector('[data-list="Pending"] .kempty'), null, 'empty state is removed');
    assert.ok(root.querySelector('[data-card-id="ord_a"]'), 'card renders after empty transition');
  } finally {
    cleanup();
  }
});

test('KDS keyed patching falls back to a full rebuild for orders without ids', async () => {
  const noId1 = { ...feedOrder, id: undefined, orderNumber: 'LU-NOID-1', status: 'Pending', timestamp: new Date(Date.UTC(2026, 0, 1, 0, 2)).toISOString() };
  const noId2 = { ...feedOrder, id: undefined, orderNumber: 'LU-NOID-2', status: 'Pending', timestamp: new Date(Date.UTC(2026, 0, 1, 0, 1)).toISOString() };
  let call = 0;
  const stub = {
    callFn: async () => {
      call += 1;
      if (call === 1) return { success: true, orders: [noId1, noId2], scanned: 2, truncated: false };
      return { success: true, orders: [{ ...noId1, status: 'Preparing' }, noId2], scanned: 2, truncated: false };
    },
  };
  const { root, cleanup } = await mountKdsForTest(stub);
  try {
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(root.querySelectorAll('[data-list="Pending"] [data-card-id=""]').length, 2, 'both id-less cards render');
    root.querySelector('[data-act="sync"]').click();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(root.querySelectorAll('[data-list="Pending"] [data-card-id=""]').length, 1, 'remaining id-less card stays in Pending');
    assert.equal(root.querySelectorAll('[data-list="Preparing"] [data-card-id=""]').length, 1, 'moved id-less card renders in Preparing');
  } finally {
    cleanup();
  }
});

test('the KDS surfaces a truncated order scan instead of showing a partial board as complete', async () => {
  let truncated = true;
  const stub = {
    callFn: async () => ({
      success: true,
      orders: [feedOrder],
      scanned: truncated ? 2000 : 1,
      truncated,
    }),
  };
  const { root, cleanup } = await mountKdsForTest(stub);
  try {
    await new Promise((r) => setTimeout(r, 60));
    const banner = root.querySelector('[data-banner] .kerr--warn');
    assert.ok(banner, 'a warning banner is shown');
    assert.match(banner.textContent, /Partial board/);
    assert.match(banner.textContent, /2000 orders/);
    assert.ok(banner.querySelector('[data-act="retry"]'), 'the banner offers a SYNC recovery');

    truncated = false;
    banner.querySelector('[data-act="retry"]').click();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(root.querySelector('[data-banner] .kerr--warn'), null, 'a complete scan clears the warning');
  } finally {
    cleanup();
  }
});

test('a duplicate status tap reports the order as already in that column', async () => {
  const stub = {
    callFn: async (name) => {
      if (name === 'updateOrderStatus') return { success: true, changed: false };
      return { success: true, orders: [feedOrder], scanned: 1, truncated: false };
    },
  };
  const { dom, root, cleanup } = await mountKdsForTest(stub);
  try {
    await new Promise((r) => setTimeout(r, 60));
    const start = root.querySelector('[data-status="Preparing"]');
    assert.ok(start, 'the pending card offers START PREPARING');
    start.click();
    await new Promise((r) => setTimeout(r, 60));
    const snack = dom.window.document.querySelector('.snack');
    assert.ok(snack, 'a snackbar reports the outcome');
    assert.match(snack.textContent, /Order already Preparing/);
  } finally {
    cleanup();
  }
});

test('live KDS updates immediately on new server snapshot, chimes, updates tab title, and recovers from stuck cache on reconnect', async () => {
  let snapCb = null;
  let listenerStarts = 0;
  let fetchCalls = 0;
  let chimeCalls = 0;
  let unlockCalls = 0;
  class FakeTimestamp {
    constructor(ms) { this.ms = ms; }
    static fromMillis(ms) { return new FakeTimestamp(ms); }
    toDate() { return new Date(this.ms); }
  }
  const docSnap = (o) => ({ id: o.id, data: () => ({ ...o, ts: new FakeTimestamp(Date.parse(o.timestamp)) }) });
  const stub = {
    callFn: async (name) => {
      if (name === 'updateOrderStatus') return { success: true, changed: true };
      fetchCalls++;
      return { success: true, orders: [feedOrder], scanned: 1, truncated: false };
    },
    playOrderChime: () => { chimeCalls++; },
    unlockAudio: () => { unlockCalls++; },
    firestore: {
      Timestamp: FakeTimestamp,
      collection: () => ({}),
      where: () => ({}),
      orderBy: () => ({}),
      limit: () => ({}),
      query: () => ({}),
      onSnapshot: (_q, _opts, onNext) => {
        listenerStarts++;
        snapCb = onNext;
        return () => {};
      },
    },
  };
  const { dom, root, cleanup } = await mountKdsForTest(stub);
  try {
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(listenerStarts, 1, 'initial live listener attached');
    assert.equal(typeof snapCb, 'function');

    // First user gesture unlocks AudioContext for subsequent live chimes.
    dom.window.document.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    assert.equal(unlockCalls, 1, 'first gesture unlocks audio');

    // Initial server snapshot with 1 pending order.
    snapCb({ docs: [docSnap(feedOrder)], metadata: { fromCache: false } });
    assert.equal(root.querySelector('[data-count="Pending"]').textContent, '1');
    assert.equal(dom.window.document.title, '(1) Luna Live Operations');
    assert.equal(chimeCalls, 0, 'initial load does not chime');
    assert.ok(root.querySelector('.kbar__dot.is-live'), 'live dot animates when server-connected');

    // Second live order arrives from Firestore -> immediately renders, chimes, updates count & title.
    const incomingOrder = {
      ...feedOrder,
      id: 'ord_live2',
      orderNumber: 'LU-LIVE2',
      customerName: 'Carlo',
      timestamp: new Date(Date.now() + 1000).toISOString(),
    };
    snapCb({ docs: [docSnap(incomingOrder), docSnap(feedOrder)], metadata: { fromCache: false } });
    assert.equal(root.querySelector('[data-count="Pending"]').textContent, '2');
    assert.equal(dom.window.document.title, '(2) Luna Live Operations');
    assert.equal(chimeCalls, 1, 'incoming live order triggers chime');
    assert.match(root.textContent, /LU-LIVE2/);

    // Simulate WebChannel stalling into cache-only mode, then network coming back online:
    // online handler must fetchActive AND restart the live listener even though isLive is true.
    snapCb({ docs: [docSnap(incomingOrder), docSnap(feedOrder)], metadata: { fromCache: true } });
    assert.equal(root.querySelector('.kbar__dot.is-live'), null, 'live pulse stops while cached');

    // A status mutation while stuck in cache-only mode must force a post-mutation resync
    // instead of leaving the card in the old column until the next poll interval.
    // Because getActiveOrders only returns [feedOrder], the stale cached incomingOrder
    // must also be dropped rather than kept as a phantom card.
    const fetchesBeforeTap = fetchCalls;
    root.querySelector(`[data-status="Preparing"][data-id="${feedOrder.id}"]`).click();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fetchCalls, fetchesBeforeTap + 1, 'status update while fromCache triggers immediate resync');
    assert.equal(root.querySelector('[data-count="Pending"]').textContent, '1', 'closed order dropped from stale cache (no phantom card)');
    assert.doesNotMatch(root.textContent, /LU-LIVE2/, 'stale cached order absent from authoritative polled response is removed');

    const prevListeners = listenerStarts;
    const prevFetches = fetchCalls;
    dom.window.dispatchEvent(new dom.window.Event('online'));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fetchCalls, prevFetches + 1, 'online event catches up via getActiveOrders while cached');
    assert.equal(listenerStarts, prevListeners + 1, 'online event restarts stuck cached listener');

    // Once back on a healthy server snapshot, a quick tab switch (< 30s) must NOT
    // tear down and restart the live listener, and an offline tab switch must NOT poll.
    snapCb({ docs: [docSnap(feedOrder)], metadata: { fromCache: false } });
    const liveListeners = listenerStarts;
    const liveFetches = fetchCalls;
    Object.defineProperty(dom.window.document, 'hidden', { value: true, configurable: true });
    dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
    Object.defineProperty(dom.window.document, 'hidden', { value: false, configurable: true });
    dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(listenerStarts, liveListeners, 'quick tab switch does not restart healthy live listener');
    assert.equal(fetchCalls, liveFetches, 'quick tab switch does not trigger fallback poll');

    dom.window.dispatchEvent(new dom.window.Event('offline'));
    Object.defineProperty(dom.window.document, 'hidden', { value: true, configurable: true });
    dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
    Object.defineProperty(dom.window.document, 'hidden', { value: false, configurable: true });
    dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(listenerStarts, liveListeners, 'offline visibility change does not restart listener');
    assert.equal(fetchCalls, liveFetches, 'offline visibility change does not fire doomed poll');
  } finally {
    cleanup();
  }
});

test('shouldReconnectOnVisible skips offline/quick switches and reconnects on sleep-wake or degraded state', async () => {
  const { shouldReconnectOnVisible, KDS_HIDDEN_RECONNECT_MS } = await import('../../app/src/staff/kds-data.ts');
  assert.equal(shouldReconnectOnVisible({ isOffline: true, isLive: false, fromCache: true, connecting: false, hiddenMs: 60_000 }), false);
  assert.equal(shouldReconnectOnVisible({ isOffline: false, isLive: false, fromCache: false, connecting: true, hiddenMs: 60_000 }), false);
  assert.equal(shouldReconnectOnVisible({ isOffline: false, isLive: true, fromCache: false, connecting: false, hiddenMs: 5_000 }), false);
  assert.equal(shouldReconnectOnVisible({ isOffline: false, isLive: true, fromCache: false, connecting: false, hiddenMs: KDS_HIDDEN_RECONNECT_MS }), true);
  assert.equal(shouldReconnectOnVisible({ isOffline: false, isLive: true, fromCache: true, connecting: false, hiddenMs: 0 }), true);
  assert.equal(shouldReconnectOnVisible({ isOffline: false, isLive: false, fromCache: false, connecting: false, hiddenMs: 0 }), true);
});

test('dashboard renders loaded orders when analytics fails transiently', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/dashboard',
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevAdd = globalThis.addEventListener;
  const prevRemove = globalThis.removeEventListener;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevGetComputedStyle = globalThis.getComputedStyle;

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);

  globalThis.__dashPartialStubs = {
    callFn: async (name) => {
      if (name === 'getSalesAnalytics') throw new Error('network timeout');
      if (name === 'getActiveOrders') {
        return {
          success: true,
          orders: [{
            id: 'ord_partial1',
            orderNumber: 'LU-PARTIAL1',
            customerName: 'Bea',
            type: 'Pickup',
            total: 120,
            timestamp: new Date().toISOString(),
            status: 'Pending',
          }],
        };
      }
      return { success: true };
    },
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../kiosk/firebase.ts') return { url: 'stub://dash-partial-firebase', shortCircuit: true };
      if (specifier === './session.ts') return { url: 'stub://dash-partial-session', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://dash-partial-firebase') {
        return { format: 'module', source: 'export const callFn = (...args) => globalThis.__dashPartialStubs.callFn(...args);', shortCircuit: true };
      }
      if (url === 'stub://dash-partial-session') {
        return {
          format: 'module',
          source: `export const fnError = () => null;
export const isAuthCode = () => false;
export const isAuthErrorText = () => false;
export const logout = async () => {};
export const staffErrorMessage = (_e, _p, offline) => offline;`,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { mountDashboard } = await import(`../../app/src/staff/dashboard.ts?partial=${Date.now()}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountDashboard(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    try {
      await new Promise((r) => setTimeout(r, 30));
      assert.match(root.textContent, /LU-PARTIAL1/, 'recent orders still render when analytics fails');
      assert.match(root.textContent, /Error connecting to server/, 'error banner still surfaces the failed analytics call');
    } finally {
      dispose();
    }
  } finally {
    hooks.deregister();
    delete globalThis.__dashPartialStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRemove;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.getComputedStyle = prevGetComputedStyle;
    dom.window.close();
  }
});

test('dashboard paints RETRYING…/disabled on the exceptions RETRY button while a load is in flight (F8/D2)', async () => {
  // F8 claimed a busy state; review D2 found loadExceptions set the flag
  // but never rendered before the await, so the paint never showed. This
  // test holds getPaymentExceptions pending and asserts the button is
  // disabled with RETRYING… mid-flight — it fails without the render().
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/dashboard',
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevAdd = globalThis.addEventListener;
  const prevRemove = globalThis.removeEventListener;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevGetComputedStyle = globalThis.getComputedStyle;

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);

  let resolveExceptions;
  let excCalls = 0;
  globalThis.__dashRetryStubs = {
    callFn: async (name) => {
      if (name === 'getSalesAnalytics') return { success: true, totalRevenue: 100, orderCount: 1, averageOrderValue: 100, totalItemsSold: 1 };
      if (name === 'getActiveOrders') return { success: true, orders: [] };
      if (name === 'getPaymentExceptions') {
        excCalls++;
        if (excCalls === 1) throw new Error('transient exceptions failure');
        return new Promise((r) => { resolveExceptions = r; });
      }
      return { success: true };
    },
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../kiosk/firebase.ts') return { url: 'stub://dash-retry-firebase', shortCircuit: true };
      if (specifier === './session.ts') return { url: 'stub://dash-retry-session', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://dash-retry-firebase') {
        return { format: 'module', source: 'export const callFn = (...args) => globalThis.__dashRetryStubs.callFn(...args);', shortCircuit: true };
      }
      if (url === 'stub://dash-retry-session') {
        return {
          format: 'module',
          source: `export const fnError = () => null;
export const isAuthCode = () => false;
export const isAuthErrorText = () => false;
export const logout = async () => {};
export const staffErrorMessage = (_e, _p, offline) => offline;`,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { mountDashboard } = await import(`../../app/src/staff/dashboard.ts?retry=${Date.now()}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountDashboard(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    try {
      // First exceptions load fails -> the error banner with RETRY appears.
      await new Promise((r) => setTimeout(r, 30));
      const retryBtn = root.querySelector('button[data-act="retry-exceptions"]');
      assert.ok(retryBtn, 'RETRY button appears after the failed exceptions load');
      assert.equal(retryBtn.disabled, false, 'RETRY starts enabled');

      // Tap RETRY: the second load hangs pending. Mid-flight the button
      // must already paint disabled + RETRYING… (the D2 regression).
      retryBtn.click();
      await new Promise((r) => setTimeout(r, 10));
      const busyBtn = root.querySelector('button[data-act="retry-exceptions"]');
      assert.ok(busyBtn, 'RETRY button still mounted mid-flight');
      assert.equal(busyBtn.disabled, true, 'RETRY is disabled while the load is in flight');
      assert.match(busyBtn.textContent, /RETRYING/, 'RETRY paints its busy label mid-flight');

      // Settle: the button re-enables (or disappears with the banner).
      resolveExceptions({ success: true, exceptions: [] });
      await new Promise((r) => setTimeout(r, 20));
      const settledBtn = root.querySelector('button[data-act="retry-exceptions"]');
      if (settledBtn) assert.equal(settledBtn.disabled, false, 'RETRY re-enables after the load settles');
    } finally {
      dispose();
    }
  } finally {
    hooks.deregister();
    delete globalThis.__dashRetryStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRemove;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.getComputedStyle = prevGetComputedStyle;
    dom.window.close();
  }
});

test('watchStaff recovers a deferred offline session automatically when online fires', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/kds',
  });
  const prevWindow = globalThis.window;
  globalThis.window = dom.window;

  let attempts = 0;
  let authCb = null;
  const fakeUser = {
    uid: 'staff_admin',
    async getIdTokenResult() {
      attempts++;
      if (attempts === 1) throw { code: 'auth/network-request-failed' };
      return { claims: { role: 'admin' } };
    },
  };
  const fakeAuth = { currentUser: fakeUser };
  globalThis.__sessionOnlineStubs = {
    auth: fakeAuth,
    onAuthStateChanged(_auth, cb) {
      authCb = cb;
      cb(fakeUser);
      return () => {};
    },
    signOut: async () => {},
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../kiosk/firebase.ts') return { url: 'stub://session-online-firebase', shortCircuit: true };
      if (specifier === 'firebase/auth') return { url: 'stub://session-online-auth', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://session-online-firebase') {
        return { format: 'module', source: 'export const firebaseAuth = async () => globalThis.__sessionOnlineStubs.auth;', shortCircuit: true };
      }
      if (url === 'stub://session-online-auth') {
        return {
          format: 'module',
          source: `export const onAuthStateChanged = (...args) => globalThis.__sessionOnlineStubs.onAuthStateChanged(...args);
export const signOut = (...args) => globalThis.__sessionOnlineStubs.signOut(...args);
export const signInWithCustomToken = async () => {};`,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { watchStaff } = await import(`../../app/src/staff/session.ts?online=${Date.now()}`);
    const seen = [];
    const unsub = watchStaff((s) => seen.push(s));
    try {
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(attempts, 1);
      assert.equal(seen[seen.length - 1], null, 'deferred offline token check keeps user gated without signing out');
      dom.window.dispatchEvent(new dom.window.Event('online'));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(attempts, 2, 'online event retries getIdTokenResult');
      assert.deepEqual(seen[seen.length - 1], { username: 'admin', role: 'admin', isAdmin: true });
      assert.ok(authCb);
    } finally {
      unsub();
    }
  } finally {
    hooks.deregister();
    delete globalThis.__sessionOnlineStubs;
    globalThis.window = prevWindow;
    dom.window.close();
  }
});

test('watchStaff deferred offline check preserves the mirrored staff session instead of flashing login', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/kds',
  });
  const prevWindow = globalThis.window;
  const prevLocalStorage = globalThis.localStorage;
  globalThis.window = dom.window;
  globalThis.localStorage = dom.window.localStorage;
  dom.window.localStorage.setItem('luna.staff.session', JSON.stringify({ username: 'admin', role: 'admin', at: Date.now() }));

  let attempts = 0;
  const fakeUser = {
    uid: 'staff_admin',
    async getIdTokenResult() {
      attempts += 1;
      if (attempts < 3) throw { code: 'auth/network-request-failed' };
      return { claims: { role: 'admin' } };
    },
  };
  globalThis.__sessionDeferStubs = {
    auth: { currentUser: fakeUser },
    onAuthStateChanged(_auth, cb) {
      cb(fakeUser);
      return () => {};
    },
    signOut: async () => {},
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../kiosk/firebase.ts') return { url: 'stub://session-defer-firebase', shortCircuit: true };
      if (specifier === 'firebase/auth') return { url: 'stub://session-defer-auth', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://session-defer-firebase') {
        return { format: 'module', source: 'export const firebaseAuth = async () => globalThis.__sessionDeferStubs.auth;', shortCircuit: true };
      }
      if (url === 'stub://session-defer-auth') {
        return {
          format: 'module',
          source: `export const onAuthStateChanged = (...args) => globalThis.__sessionDeferStubs.onAuthStateChanged(...args);
export const signOut = (...args) => globalThis.__sessionDeferStubs.signOut(...args);
export const signInWithCustomToken = async () => {};`,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { watchStaff } = await import(`../../app/src/staff/session.ts?defer=${Date.now()}`);
    const seen = [];
    const unsub = watchStaff((s) => seen.push(s));
    try {
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(seen[seen.length - 1], { username: 'admin', role: 'admin', isAdmin: true }, 'mirrored session stays painted while offline verification defers');
      assert.ok(!seen.includes(null), 'defer must not emit null over a matching cached session');
      const kept = JSON.parse(dom.window.localStorage.getItem('luna.staff.session'));
      assert.equal(kept.username, 'admin', 'the snapshot the next load paints from is not wiped');
      assert.equal(kept.role, 'admin');
      assert.equal(typeof kept.at, 'number', 'snapshot carries its freshness timestamp');
      // The preserved snapshot must not masquerade as a verified session:
      // the first deferred retry (still offline) has to re-defer, not stop,
      // so a later `online` event still re-runs token verification.
      dom.window.dispatchEvent(new dom.window.Event('online'));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(attempts, 2, 'first deferred retry re-verifies while offline');
      dom.window.dispatchEvent(new dom.window.Event('online'));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(attempts, 3, 'a later online event still triggers getIdTokenResult after re-deferring');
    } finally {
      unsub();
    }
  } finally {
    hooks.deregister();
    delete globalThis.__sessionDeferStubs;
    globalThis.window = prevWindow;
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
    dom.window.close();
  }
});

test('watchStaff bind retry keeps retrying at the capped delay after ladder exhaustion while listeners remain', async () => {
  // Audit P3: after BIND_RETRY_DELAYS_MS exhausts, a mounted gate must keep
  // retrying at the capped delay — stopping after ~17s stranded a slow-
  // booting offline tablet on login (or a snapshot with no live listener).
  // The F5 reset (fresh mounts restart the ladder) is retained on top.
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/kds',
  });
  const prevWindow = globalThis.window;
  globalThis.window = dom.window;

  // firebaseAuth() succeeds; the dynamic import('firebase/auth') inside
  // bind() rejects the first 4 times (initial attempt + 3 ladder retries),
  // then succeeds. Each bind() attempt calls firebaseAuth() once, so the
  // auth-call count tracks bind attempts.
  let authCalls = 0;
  globalThis.__sessionBindRetryStubs = {
    auth: {},
    authCalls: () => authCalls,
    bump: () => { authCalls++; },
    allowedFailures: 4,
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../kiosk/firebase.ts') return { url: 'stub://session-bindretry-firebase', shortCircuit: true };
      if (specifier === 'firebase/auth') return { url: 'stub://session-bindretry-auth', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://session-bindretry-firebase') {
        return {
          format: 'module',
          source: 'export const firebaseAuth = async () => { globalThis.__sessionBindRetryStubs.bump(); return globalThis.__sessionBindRetryStubs.auth; };',
          shortCircuit: true,
        };
      }
      if (url === 'stub://session-bindretry-auth') {
        return {
          format: 'module',
          // bind() does `await import('firebase/auth')` then destructures
          // onAuthStateChanged. Evaluating this module throws while
          // failures remain, which is exactly import() rejecting.
          source: 'const s = globalThis.__sessionBindRetryStubs; if (s.authCalls() <= s.allowedFailures) throw new Error("chunk load failed"); export const onAuthStateChanged = (_auth, cb) => { cb(null); return () => {}; }; export const signOut = async () => {}; export const signInWithCustomToken = async () => {};',
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  const { mock } = await import('node:test');
  mock.timers.enable({ apis: ['setTimeout'] });
  let unsubs = [];
  try {
    const { watchStaff } = await import(`../../app/src/staff/session.ts?bindretry=${Date.now()}`);
    const seen = [];
    unsubs.push(watchStaff((s) => seen.push(s)));
    // Flush the first failed bind (microtasks), then walk the 2s/5s/10s
    // ladder with fake timers until it exhausts (4 failed attempts total:
    // initial + 3 retries; `allowedFailures: 4` keeps every attempt failing).
    // The bind() rejection chain (dynamic import + Promise.all) needs
    // several microtask turns to reach the catch that schedules the next
    // retry; flush generously after each tick.
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    mock.timers.tick(0);
    await flush();
    const afterFirst = globalThis.__sessionBindRetryStubs.authCalls();
    assert.ok(afterFirst >= 1, 'first mount starts a bind attempt');
    mock.timers.tick(2_000);
    await flush();
    mock.timers.tick(5_000);
    await flush();
    mock.timers.tick(10_000);
    await flush();
    mock.timers.tick(0);
    await flush();
    const exhaustedCalls = globalThis.__sessionBindRetryStubs.authCalls();
    assert.ok(exhaustedCalls > afterFirst, `ladder retries ran (attempts=${exhaustedCalls})`);
    // Audit P3: while the SAME listener remains mounted, bind must keep
    // retrying at the capped last delay (10s) without any fresh mount —
    // the old code stopped here and stranded the gate for good.
    mock.timers.tick(10_000);
    await flush();
    assert.ok(
      globalThis.__sessionBindRetryStubs.authCalls() > exhaustedCalls,
      'mounted listener keeps retrying at the capped delay after ladder exhaustion',
    );
    // F5 (retained): a fresh mount also still binds (ladder counter reset).
    unsubs.push(watchStaff((s) => seen.push(s)));
    mock.timers.tick(0);
    await flush();
    assert.ok(
      globalThis.__sessionBindRetryStubs.authCalls() > exhaustedCalls,
      'a fresh mount after exhaustion binds again (ladder reset)',
    );
    for (const u of unsubs) u();
    unsubs = [];
  } finally {
    for (const u of unsubs) u();
    mock.timers.reset();
    hooks.deregister();
    delete globalThis.__sessionBindRetryStubs;
    globalThis.window = prevWindow;
    dom.window.close();
  }
});

test('KDS offline during initial stalled connect clears connecting so online restarts live listener', async () => {
  let listenerStarts = 0;
  let snapCb = null;
  class FakeTimestamp {
    constructor(ms) { this.ms = ms; }
    static fromMillis(ms) { return new FakeTimestamp(ms); }
    toDate() { return new Date(this.ms); }
  }
  const stub = {
    callFn: async () => ({ success: true, orders: [feedOrder], scanned: 1, truncated: false }),
    firestore: {
      Timestamp: FakeTimestamp,
      collection: () => ({}),
      where: () => ({}),
      orderBy: () => ({}),
      limit: () => ({}),
      query: () => ({}),
      onSnapshot: (_q, _opts, onNext) => {
        listenerStarts++;
        snapCb = onNext;
        return () => {};
      },
    },
  };
  const { dom, root, cleanup } = await mountKdsForTest(stub);
  try {
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(listenerStarts, 1, 'initial live listener started and has not called back');
    assert.match(root.querySelector('.kbar__feed')?.textContent ?? '', /Connecting/);

    dom.window.dispatchEvent(new dom.window.Event('offline'));
    dom.window.dispatchEvent(new dom.window.Event('online'));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(listenerStarts, 2, 'online must restart live listener instead of staying stuck in connecting');

    snapCb({
      metadata: { fromCache: false },
      docs: [{ id: feedOrder.id, data: () => ({ ...feedOrder, ts: new FakeTimestamp(Date.parse(feedOrder.timestamp)) }) }],
    });
    assert.match(root.querySelector('.kbar__feed')?.textContent ?? '', /Live/);
  } finally {
    cleanup();
  }
});

test('KDS live server snapshot clears prior polling error and truncation banner, and HISTORY fetches while cached', async () => {
  let snapCb = null;
  let mode = 'truncated';
  const fetchArgs = [];
  class FakeTimestamp {
    constructor(ms) { this.ms = ms; }
    static fromMillis(ms) { return new FakeTimestamp(ms); }
    toDate() { return new Date(this.ms); }
  }
  const docSnap = (o) => ({ id: o.id, data: () => ({ ...o, ts: new FakeTimestamp(Date.parse(o.timestamp)) }) });
  const stub = {
    callFn: async (name, params) => {
      if (name === 'getActiveOrders') {
        fetchArgs.push(params);
        if (mode === 'error') throw new Error('offline');
        return {
          success: true,
          orders: [feedOrder],
          scanned: mode === 'truncated' ? 2000 : 1,
          truncated: mode === 'truncated',
        };
      }
      return { success: true };
    },
    firestore: {
      Timestamp: FakeTimestamp,
      collection: () => ({}),
      where: () => ({}),
      orderBy: () => ({}),
      limit: () => ({}),
      query: () => ({}),
      onSnapshot: (_q, _opts, onNext) => {
        // The feed restarts its live listener on the History toggle (F3);
        // the newest registration owns the board from then on.
        snapCb = onNext;
        return () => {};
      },
    },
  };
  const { root, cleanup } = await mountKdsForTest(stub);
  try {
    await new Promise((r) => setTimeout(r, 40));
    // Cached snapshot sets wasLive = true while fromCache = true.
    snapCb({ docs: [docSnap(feedOrder)], metadata: { fromCache: true } });

    // Manual sync returns a truncated fallback scan -> Partial board warning appears.
    root.querySelector('[data-act="sync"]').click();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(root.querySelector('[data-banner] .kerr--warn'), 'truncated scan shows warning while cached');

    // Toggling HISTORY while stuck in cache-only mode must fetch completed orders.
    const beforeHistory = fetchArgs.length;
    root.querySelector('[data-act="history"]').click();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fetchArgs.length, beforeHistory + 1, 'HISTORY toggle triggers getActiveOrders while cached');
    assert.equal(fetchArgs[fetchArgs.length - 1]?.includeCompleted, true);

    // A subsequent polling failure shows the error banner.
    mode = 'error';
    root.querySelector('[data-act="sync"]').click();
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(root.querySelector('[data-banner] .kerr[role="alert"]'), 'polling failure shows error alert');

    // Fresh server snapshot arrives (wasLive was already true) -> clears both error and truncation banners.
    snapCb({ docs: [docSnap(feedOrder)], metadata: { fromCache: false } });
    assert.equal(root.querySelector('[data-banner] .kerr'), null, 'live server snapshot clears stale error and truncation banners');
  } finally {
    cleanup();
  }
});

test('openStaffConsole signs out and closes on auth-expired triggerManualReport', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  dom.window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function close() {
    this.open = false;
    this.dispatchEvent(new dom.window.Event('close'));
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;

  let logoutCalls = 0;
  let onLogoutCalls = 0;
  const snacks = [];
  globalThis.__consoleStubs = {
    callFn: async () => {
      const err = new Error('Sign in required');
      err.code = 'functions/unauthenticated';
      throw err;
    },
    logout: async () => { logoutCalls++; },
    snack: (msg, opts) => { snacks.push({ msg, opts }); },
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/console.ts') || context.parentURL?.includes('app/src/staff/nav.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === './console.css') return { url: 'stub://console-css', shortCircuit: true };
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://console-firebase', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://console-session', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://console-snackbar', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://console-css') return { format: 'module', source: '', shortCircuit: true };
      if (url === 'stub://console-firebase') {
        return { format: 'module', source: 'export const callFn = (...a) => globalThis.__consoleStubs.callFn(...a);', shortCircuit: true };
      }
      if (url === 'stub://console-session') {
        return {
          format: 'module',
          source: `
            export const fnError = (e) => e && e.code ? { code: String(e.code).replace(/^functions\\//, ''), message: e.message || e.code } : null;
            export const isAuthCode = (c) => c === 'unauthenticated' || c === 'permission-denied';
            export const logout = () => globalThis.__consoleStubs.logout();
          `,
          shortCircuit: true,
        };
      }
      if (url === 'stub://console-snackbar') {
        return { format: 'module', source: 'export const snack = (...a) => globalThis.__consoleStubs.snack(...a);', shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { openStaffConsole } = await import(`../../app/src/staff/console.ts?t=${Date.now()}`);
    openStaffConsole(() => { onLogoutCalls++; });
    const dialog = dom.window.document.querySelector('dialog.scon');
    assert.ok(dialog, 'staff console dialog opens');
    dialog.querySelector('[data-act="report"]').click();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(logoutCalls, 1, 'auth failure triggers logout()');
    assert.equal(onLogoutCalls, 1, 'auth failure notifies host via onLogout()');
    assert.equal(dom.window.document.querySelector('dialog.scon'), null, 'dialog closes on auth failure');
    assert.match(snacks[0]?.msg ?? '', /Staff session expired \(unauthenticated\)/);
  } finally {
    hooks.deregister();
    delete globalThis.__consoleStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    dom.window.close();
  }
});

test('openStaffConsole sends the picked past date as dateLabel to triggerManualReport (F9)', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  dom.window.HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function close() {
    this.open = false;
    this.dispatchEvent(new dom.window.Event('close'));
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;

  const calls = [];
  globalThis.__consoleStubs = {
    callFn: async (name, data) => {
      calls.push({ name, data });
      return { success: true, message: 'SUCCESS' };
    },
    logout: async () => {},
    snack: () => {},
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/console.ts') || context.parentURL?.includes('app/src/staff/nav.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === './console.css') return { url: 'stub://console-css', shortCircuit: true };
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://console-firebase', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://console-session', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://console-snackbar', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://console-css') return { format: 'module', source: '', shortCircuit: true };
      if (url === 'stub://console-firebase') {
        return { format: 'module', source: 'export const callFn = (...a) => globalThis.__consoleStubs.callFn(...a);', shortCircuit: true };
      }
      if (url === 'stub://console-session') {
        return {
          format: 'module',
          source: `
            export const fnError = (e) => e && e.code ? { code: String(e.code).replace(/^functions\\//, ''), message: e.message || e.code } : null;
            export const isAuthCode = (c) => c === 'unauthenticated' || c === 'permission-denied';
            export const logout = () => globalThis.__consoleStubs.logout();
          `,
          shortCircuit: true,
        };
      }
      if (url === 'stub://console-snackbar') {
        return { format: 'module', source: 'export const snack = (...a) => globalThis.__consoleStubs.snack(...a);', shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { openStaffConsole } = await import(`../../app/src/staff/console.ts?t=${Date.now() + 1}`);
    const { phtDateLabel } = await import('../../app/src/kiosk/order.ts');
    openStaffConsole(() => {});
    const dialog = dom.window.document.querySelector('dialog.scon');
    assert.ok(dialog, 'staff console dialog opens');

    const yesterday = phtDateLabel(new Date(Date.now() - 24 * 60 * 60 * 1000));
    const input = dialog.querySelector('#scon-report-date');
    assert.ok(input, 'past-day resend date input renders');
    input.value = yesterday;
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    dialog.querySelector('[data-act="report"]').click();
    await new Promise((r) => setTimeout(r, 30));

    const report = calls.find((c) => c.name === 'triggerManualReport');
    assert.ok(report, 'triggerManualReport is called');
    assert.equal(report.data?.dateLabel, yesterday, 'picked past date flows to the callable as dateLabel (F9)');
  } finally {
    hooks.deregister();
    delete globalThis.__consoleStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    dom.window.close();
  }
});

test('mountDashboard preserves healthy recent orders when getSalesAnalytics fails transiently', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevAdd = globalThis.addEventListener;
  const prevRemove = globalThis.removeEventListener;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.cancelAnimationFrame = () => {};

  globalThis.__dashStubs = {
    callFn: async (name) => {
      if (name === 'getSalesAnalytics') throw new Error('analytics timeout');
      if (name === 'getActiveOrders') {
        return { success: true, orders: [feedOrder] };
      }
      return { success: true };
    },
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/dashboard.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://dash-firebase', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://dash-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://dash-firebase') {
        return { format: 'module', source: 'export const callFn = (...a) => globalThis.__dashStubs.callFn(...a);', shortCircuit: true };
      }
      if (url === 'stub://dash-session') {
        return {
          format: 'module',
          source: `
            export const fnError = () => null;
            export const isAuthCode = () => false;
            export const isAuthErrorText = () => false;
            export const logout = async () => {};
            export const staffErrorMessage = (_e, _p, offline) => offline;
          `,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { mountDashboard } = await import(`../../app/src/staff/dashboard.ts?t=${Date.now()}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountDashboard(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(root.querySelector('.derr[role="alert"]'), 'analytics failure surfaces an alert banner');
    assert.match(root.textContent, /LU-FEED1/, 'healthy recent orders still render despite analytics failure');
    dispose();
  } finally {
    hooks.deregister();
    delete globalThis.__dashStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRemove;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    dom.window.close();
  }
});

test('kdsSnapshotSignature stays stable for identical orders and detects field or item changes', async () => {
  const { kdsSnapshotSignature } = await import('../../app/src/staff/kds-data.ts');
  const base = [
    {
      id: 'ord1',
      orderNumber: 'LU-1',
      status: 'Pending',
      paymentStatus: 'NOT PAID',
      paymentMethod: 'Cash',
      type: 'Pickup',
      customerName: 'Ana',
      customerPhone: '09171234567',
      customerAddress: 'Pickup',
      total: 99,
      timestamp: '2026-11-24T10:00:00.000Z',
      items: [{ name: 'Shawarma Wrap', variant: 'Solo', quantity: 1 }],
    },
  ];
  assert.equal(kdsSnapshotSignature(base), kdsSnapshotSignature(structuredClone(base)));
  assert.notEqual(
    kdsSnapshotSignature(base),
    kdsSnapshotSignature([{ ...base[0], status: 'Preparing' }]),
  );
  assert.notEqual(
    kdsSnapshotSignature(base),
    kdsSnapshotSignature([{ ...base[0], items: [{ name: 'Shawarma Wrap', variant: 'Solo', quantity: 2 }] }]),
  );
  assert.notEqual(
    kdsSnapshotSignature(base),
    kdsSnapshotSignature([{ ...base[0], lat: 9.02, lng: 125.51 }]),
  );
  assert.notEqual(
    kdsSnapshotSignature(base),
    kdsSnapshotSignature([{ ...base[0], feesTotal: 25, fees: [{ label: 'Delivery', amount: 25 }] }]),
  );
});

test('staff service worker classifies only /staff HTML pages as navigation cache entries', () => {
  const swSrc = readFileSync(new URL('../../app/public/staff/sw.js', import.meta.url), 'utf8');
  const match = swSrc.match(/function isNavigationCacheUrl\(url\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'isNavigationCacheUrl helper exists in sw.js');
  const isNavigationCacheUrl = new Function(`${match[0]}; return isNavigationCacheUrl;`)();
  assert.equal(isNavigationCacheUrl('https://lunabitesanddelights.web.app/staff/'), true);
  assert.equal(isNavigationCacheUrl('https://lunabitesanddelights.web.app/staff/kds'), true);
  assert.equal(isNavigationCacheUrl('https://lunabitesanddelights.web.app/staff/sw.js'), false);
  assert.equal(isNavigationCacheUrl('https://lunabitesanddelights.web.app/staff/manifest.webmanifest'), false);
  assert.equal(isNavigationCacheUrl('https://lunabitesanddelights.web.app/_astro/chunk.js'), false);
  assert.equal(isNavigationCacheUrl('https://lunabitesanddelights.web.app/img/promo.webp'), false);
});

test('mountKds guards external back navigation, clears cart on exit, and ignores intermediate smooth-scroll events', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://lunabitesanddelights.web.app/staff/kds',
    referrer: 'https://t.me/lunabites',
  });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevHistory = globalThis.history;
  const prevMatchMedia = globalThis.matchMedia;
  const prevAddEventListener = globalThis.addEventListener;
  const prevRemoveEventListener = globalThis.removeEventListener;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

  let historyBackCalls = 0;
  const fakeHistory = {
    length: 3,
    back() {
      historyBackCalls += 1;
    },
  };
  globalThis.history = fakeHistory;
  Object.defineProperty(dom.window, 'history', { value: fakeHistory, configurable: true });

  const fakeMatchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  });
  globalThis.matchMedia = fakeMatchMedia;
  dom.window.matchMedia = fakeMatchMedia;

  const events = [];
  const navigatedTo = [];
  globalThis.__kdsBugfixStubs = {
    callFn: async () => ({ success: true, orders: [] }),
    clearCart: () => events.push('cart.clear'),
    logout: async () => { events.push('logout'); },
    go: (path) => navigatedTo.push(path),
  };

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '../kiosk/firebase.ts') return { url: 'stub://kds-bugfix-firebase', shortCircuit: true };
      if (specifier === '../kiosk/cart.ts') return { url: 'stub://kds-bugfix-cart', shortCircuit: true };
      if (specifier === './chime.ts') return { url: 'stub://kds-bugfix-chime', shortCircuit: true };
      if (specifier === './session.ts') return { url: 'stub://kds-bugfix-session', shortCircuit: true };
      if (specifier === './ui.ts' && context.parentURL?.includes('app/src/staff/kds.ts')) {
        return { url: 'stub://kds-bugfix-ui', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://kds-bugfix-firebase') {
        return {
          format: 'module',
          source: `export const callFn = (...args) => globalThis.__kdsBugfixStubs.callFn(...args);
export const firebaseDb = () => Promise.reject(new Error('offline'));`,
          shortCircuit: true,
        };
      }
      if (url === 'stub://kds-bugfix-cart') {
        return {
          format: 'module',
          source: 'export const cart = { clear: () => globalThis.__kdsBugfixStubs.clearCart() };',
          shortCircuit: true,
        };
      }
      if (url === 'stub://kds-bugfix-chime') {
        return {
          format: 'module',
          source: 'export let soundEnabled = false; export const setSound = () => {}; export const playOrderChime = () => {}; export const unlockAudio = () => {};',
          shortCircuit: true,
        };
      }
      if (url === 'stub://kds-bugfix-session') {
        return {
          format: 'module',
          source: `export const fnError = () => null;
export const isAuthCode = () => false;
export const isAuthErrorText = () => false;
export const logout = () => globalThis.__kdsBugfixStubs.logout();`,
          shortCircuit: true,
        };
      }
      if (url === 'stub://kds-bugfix-ui') {
        return {
          format: 'module',
          source: `export * from '${new URL('../../app/src/staff/ui.ts', import.meta.url).href}';
export const go = (path) => globalThis.__kdsBugfixStubs.go(path);`,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const { mountKds } = await import(`../../app/src/staff/kds.ts?bugfix=${Date.now()}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountKds(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await new Promise((r) => setTimeout(r, 20));

    const panes = root.querySelector('[data-panes]');
    assert.ok(panes, 'mobile viewport should render tab panes');
    Object.defineProperty(panes, 'clientWidth', { value: 300, configurable: true });
    let scrollLeft = 0;
    Object.defineProperty(panes, 'scrollLeft', {
      get: () => scrollLeft,
      set: (v) => { scrollLeft = v; },
      configurable: true,
    });
    const scrollToCalls = [];
    panes.scrollTo = (opts) => {
      scrollToCalls.push(opts);
    };

    // Click non-adjacent tab 3 (Done) from tab 0
    root.querySelector('[data-tab="3"]').click();
    assert.equal(root.querySelector('[data-tab="3"]').getAttribute('aria-selected'), 'true');
    assert.equal(scrollToCalls.length, 1);
    assert.equal(scrollToCalls[0].left, 900);

    // Simulate intermediate smooth-scroll positions (0, 300, 600) — must not revert active tab
    for (const pos of [0, 300, 600]) {
      scrollLeft = pos;
      panes.dispatchEvent(new dom.window.Event('scroll'));
      assert.equal(
        root.querySelector('[data-tab="3"]').getAttribute('aria-selected'),
        'true',
        `intermediate scrollLeft=${pos} must not revert selected tab`,
      );
    }

    // Arrive at target pane (900) to unlock, then manual swipe to pane 1 (300) updates tab
    scrollLeft = 900;
    panes.dispatchEvent(new dom.window.Event('scroll'));
    scrollLeft = 300;
    panes.dispatchEvent(new dom.window.Event('scroll'));
    assert.equal(root.querySelector('[data-tab="1"]').getAttribute('aria-selected'), 'true');

    // Back action with external referrer must go to /staff/dashboard, never history.back()
    assert.equal(root.querySelector('[data-act="back"]'), null, 'external referrer omits header back button');
    const syntheticBack = dom.window.document.createElement('button');
    syntheticBack.dataset.act = 'back';
    root.appendChild(syntheticBack);
    syntheticBack.click();
    assert.equal(historyBackCalls, 0, 'external referrer must not call history.back()');
    assert.ok(navigatedTo.includes('/staff/dashboard'), 'back should navigate to /staff/dashboard');
    syntheticBack.remove();

    // Exit button should clear cart before logout
    root.querySelector('[data-act="exit"]').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(events, ['cart.clear', 'logout'], 'exit must clear POS cart before logout');

    dispose();

    // Same-origin referrer renders the back button and uses history.back()
    const sameOriginDom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'https://lunabitesanddelights.web.app/staff/kds',
      referrer: 'https://lunabitesanddelights.web.app/staff/dashboard',
    });
    try {
      globalThis.window = sameOriginDom.window;
      globalThis.document = sameOriginDom.window.document;
      globalThis.location = sameOriginDom.window.location;
      globalThis.addEventListener = sameOriginDom.window.addEventListener.bind(sameOriginDom.window);
      globalThis.removeEventListener = sameOriginDom.window.removeEventListener.bind(sameOriginDom.window);
      sameOriginDom.window.matchMedia = fakeMatchMedia;
      Object.defineProperty(sameOriginDom.window, 'history', { value: fakeHistory, configurable: true });

      const sameRoot = sameOriginDom.window.document.getElementById('root');
      const disposeSame = mountKds(sameRoot, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
      await new Promise((r) => setTimeout(r, 20));

      const sameBackBtn = sameRoot.querySelector('[data-act="back"]');
      assert.ok(sameBackBtn, 'same-origin referrer renders header back button');
      sameBackBtn.click();
      assert.equal(historyBackCalls, 1, 'same-origin referrer with history should call history.back()');
      disposeSame();
    } finally {
      sameOriginDom.window.close();
    }
  } finally {
    hooks.deregister();
    delete globalThis.__kdsBugfixStubs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    globalThis.history = prevHistory;
    globalThis.matchMedia = prevMatchMedia;
    globalThis.addEventListener = prevAddEventListener;
    globalThis.removeEventListener = prevRemoveEventListener;
    dom.window.close();
  }
});

test('staff screens resolve from a path, and /staff is the live board', async () => {
  const { staffScreenFor, STAFF_SCREENS } = await import('../../app/src/staff/router.ts');
  const { STAFF_NAV_ITEMS } = await import('../../app/src/staff/nav.ts');

  assert.equal(staffScreenFor('/staff/kds')?.section, 'kds');
  // /staff/ is the sign-in entry and boots the same board.
  assert.equal(staffScreenFor('/staff/')?.section, 'kds');
  assert.equal(staffScreenFor('/staff')?.section, 'kds');
  assert.equal(staffScreenFor('/staff/dashboard')?.section, 'dashboard');
  assert.equal(staffScreenFor('/staff/menu')?.section, 'menu');
  assert.equal(staffScreenFor('/staff/analytics')?.section, 'reports');
  assert.equal(staffScreenFor('/staff/lifetime')?.section, 'reports');
  assert.equal(staffScreenFor('/staff/notes')?.section, 'notes');

  // Anything that is not a workspace screen must stay a real navigation.
  assert.equal(staffScreenFor('/kiosk/menu'), null);
  assert.equal(staffScreenFor('/staff/unknown'), null);
  assert.equal(staffScreenFor('/'), null);

  // Every nav link must land on a screen, or the click falls back to a reload.
  for (const item of STAFF_NAV_ITEMS) {
    assert.ok(staffScreenFor(item.href), `${item.href} resolves to a screen`);
  }
  // The two report tabs share one chunk but are separate screens.
  assert.equal(STAFF_SCREENS.filter((s) => s.section === 'reports').length, 2);
});

test('the staff layout ships every workspace stylesheet, and no page adds its own', async () => {
  const { readdirSync } = await import('node:fs');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const layout = readFileSync(join(root, 'app/src/layouts/Staff.astro'), 'utf8');
  // Screens swap inside one document, so a later screen's <head> never loads.
  for (const css of ['staff.css', 'kds.css', 'reports.css', 'notes.css', 'menu-manager.css']) {
    assert.ok(layout.includes(`staff/${css}`), `${css} is imported by the layout`);
  }
  for (const page of readdirSync(join(root, 'app/src/pages/staff'))) {
    const src = readFileSync(join(root, 'app/src/pages/staff', page), 'utf8');
    assert.doesNotMatch(src, /import '.*\.css'/, `${page} must not import a stylesheet the layout owns`);
  }
});

test('screen caches read back from memory and from the sessionStorage mirror', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://lunabitesanddelights.web.app/staff/kds' });
  const prevSessionStorage = globalThis.sessionStorage;
  globalThis.sessionStorage = dom.window.sessionStorage;
  try {
    const { peekCache, writeCache, clearStaffCaches } = await import('../../app/src/staff/cache.ts');
    assert.equal(peekCache('board'), null, 'an empty cache reads as null');

    writeCache('board', [{ id: 'a', status: 'Pending' }]);
    assert.deepEqual(peekCache('board'), [{ id: 'a', status: 'Pending' }]);
    assert.match(dom.window.sessionStorage.getItem('luna.staff.cache.board') ?? '', /"id":"a"/);

    // A reload: memory is gone, the mirror carries the last payload.
    clearStaffCaches();
    dom.window.sessionStorage.setItem(
      'luna.staff.cache.mirror',
      JSON.stringify({ __lunaCacheAt: Date.now(), data: { notes: [] } }),
    );
    assert.deepEqual(peekCache('mirror'), { notes: [] });

    // A stale mirror entry (e.g. a tab reopened long after it was drawn) must
    // not paint as live data, and pre-TTL raw entries are treated as expired.
    clearStaffCaches();
    dom.window.sessionStorage.setItem(
      'luna.staff.cache.stale',
      JSON.stringify({ __lunaCacheAt: Date.now() - 60 * 60 * 1000, data: { notes: ['old'] } }),
    );
    assert.equal(peekCache('stale'), null, 'entries older than the TTL are dropped, not painted');
    assert.equal(dom.window.sessionStorage.getItem('luna.staff.cache.stale'), null);
    dom.window.sessionStorage.setItem('luna.staff.cache.legacy', JSON.stringify({ notes: [] }));
    assert.equal(peekCache('legacy'), null, 'timestamp-less legacy entries are expired');

    clearStaffCaches();
    assert.equal(peekCache('mirror'), null);
    assert.equal(dom.window.sessionStorage.getItem('luna.staff.cache.mirror'), null);
  } finally {
    globalThis.sessionStorage = prevSessionStorage;
    dom.window.close();
  }
});

test('mountMenuManager: a load gone stale via mutation clears refreshing and does not apply its payload', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://luna.test/staff/menu' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  const prevAdd = globalThis.addEventListener;
  const prevRem = globalThis.removeEventListener;
  const prevFetch = globalThis.fetch;
  const prevAbortController = globalThis.AbortController;
  const prevSessionStorage = globalThis.sessionStorage;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.sessionStorage = dom.window.sessionStorage;
  // jsdom elements reject Node-realm AbortSignals in addEventListener options.
  globalThis.AbortController = dom.window.AbortController;

  // Each menu-config fetch stays pending until the test resolves it, so the
  // mount load can be made stale by a mutation completing underneath it.
  const pendingFetches = [];
  globalThis.fetch = () =>
    new Promise((resolve) => {
      pendingFetches.push(() =>
        resolve({ status: 200, ok: true, json: async () => ({ fields: {} }) }),
      );
    });

  globalThis.__mmStubs = {
    callFn: async (name) => {
      if (name === 'updateMenuOverride') {
        return { success: true, items: { e6: { outOfStock: true } }, customItems: {} };
      }
      return { success: true };
    },
  };

  const nonce = `mm=${Date.now()}-${Math.random()}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? '';
      const inGraph =
        parent.includes('app/src/staff/menu-manager.ts') ||
        parent.includes('app/src/staff/nav.ts') ||
        parent.includes('app/src/staff/call.ts');
      if (inGraph && specifier === '../kiosk/firebase.ts') return { url: 'stub://mm-firebase', shortCircuit: true };
      if (inGraph && specifier === '../kiosk/snackbar.ts') return { url: 'stub://mm-snack', shortCircuit: true };
      if (
        (parent.includes('app/src/staff/call.ts') ||
          parent.includes('app/src/staff/nav.ts') ||
          parent.includes('app/src/staff/menu-manager.ts')) &&
        specifier === './session.ts'
      ) {
        return { url: 'stub://mm-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://mm-firebase') {
        return { format: 'module', source: 'export const callFn = (...a) => globalThis.__mmStubs.callFn(...a);', shortCircuit: true };
      }
      if (url === 'stub://mm-snack') {
        return { format: 'module', source: 'export const snack = () => {};', shortCircuit: true };
      }
      if (url === 'stub://mm-session') {
        return {
          format: 'module',
          source:
            'export const fnError = () => null; export const isAuthCode = () => false; export const isAuthErrorText = () => false; export const staffErrorMessage = (_e, p) => p; export const logout = async () => {}; export const cachedStaff = () => null;',
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  const tick = () => new Promise((r) => setTimeout(r, 20));
  try {
    clearStaffCaches();
    const { mountMenuManager } = await import(`../../app/src/staff/menu-manager.ts?${nonce}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountMenuManager(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await tick();

    const refresh = () => root.querySelector('[data-act="refresh"]');
    const toggleE6 = () => root.querySelector('[data-toggle-stock="e6"]');
    assert.ok(refresh()?.disabled, 'refresh is disabled while the mount load is in flight');
    assert.equal(toggleE6()?.getAttribute('aria-checked'), 'true', 'e6 starts in stock');

    // Toggle e6 out of stock while the mount fetch is still pending: the
    // mutation bumps the fetch sequence, making the in-flight load stale.
    toggleE6()?.click();
    await tick();
    assert.equal(toggleE6()?.getAttribute('aria-checked'), 'false', 'mutation result is applied');

    // The stale mount load now resolves with an empty (in-stock) payload. It
    // must neither overwrite the mutation nor strand the refresh button.
    assert.equal(pendingFetches.length, 1);
    pendingFetches[0]();
    await tick();
    assert.equal(refresh()?.disabled, false, 'stale load releases the refresh button');
    assert.equal(toggleE6()?.getAttribute('aria-checked'), 'false', 'stale payload was not applied');

    // A fresh refresh is a newer load and still wins when it resolves.
    refresh()?.click();
    await tick();
    assert.equal(pendingFetches.length, 2);
    pendingFetches[1]();
    await tick();
    assert.equal(refresh()?.disabled, false);
    assert.equal(toggleE6()?.getAttribute('aria-checked'), 'true', 'newer load payload is applied');

    dispose();
  } finally {
    hooks.deregister();
    clearStaffCaches();
    globalThis.fetch = prevFetch;
    globalThis.AbortController = prevAbortController;
    globalThis.sessionStorage = prevSessionStorage;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRem;
    dom.window.close();
  }
});

test('mountMenuManager slim-first load: photo-bearing custom item triggers a second full-doc fetch and merges bytes (F10)', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://luna.test/staff/menu' });
  const prev = {
    window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement,
    getComputedStyle: globalThis.getComputedStyle, requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame, addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener, fetch: globalThis.fetch,
    AbortController: globalThis.AbortController, sessionStorage: globalThis.sessionStorage,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.AbortController = dom.window.AbortController;

  const str = (value) => ({ stringValue: value });
  const num = (value) => ({ integerValue: String(value) });
  const bool = (value) => ({ booleanValue: value });
  const mapVal = (fields) => ({ mapValue: { fields } });
  const doc = (fields) => ({ fields });
  const slimDoc = doc({
    items: mapVal({}),
    customItems: mapVal({
      custom_test: mapVal({
        id: str('custom_test'), name: str('Test Special'), description: str(''),
        price: num(120), sectionId: str('drinks'), hasImage: bool(true),
      }),
    }),
  });
  const fullDoc = doc({
    items: mapVal({}),
    customItems: mapVal({
      custom_test: mapVal({
        id: str('custom_test'), name: str('Test Special'), description: str(''),
        price: num(120), sectionId: str('drinks'),
        imageDataUrl: str('data:image/png;base64,iVBORw0KGgo='),
      }),
    }),
  });
  const fetchedUrls = [];
  globalThis.fetch = async (url) => {
    fetchedUrls.push(String(url));
    const isPublic = String(url).includes('menuPublic');
    return { status: 200, ok: true, json: async () => (isPublic ? slimDoc : fullDoc) };
  };
  globalThis.__mmStubs = {
    callFn: async () => ({ success: true }),
  };
  const stub = (url, source) => ({ url, source, format: 'module', shortCircuit: true });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? '';
      const inGraph =
        parent.includes('app/src/staff/menu-manager.ts') ||
        parent.includes('app/src/staff/nav.ts') ||
        parent.includes('app/src/staff/call.ts');
      if (inGraph && specifier === '../kiosk/firebase.ts') return { url: 'stub://mm10-firebase', shortCircuit: true };
      if (inGraph && specifier === '../kiosk/snackbar.ts') return { url: 'stub://mm10-snack', shortCircuit: true };
      if (
        (parent.includes('app/src/staff/call.ts') ||
          parent.includes('app/src/staff/nav.ts') ||
          parent.includes('app/src/staff/menu-manager.ts')) &&
        specifier === './session.ts'
      ) {
        return { url: 'stub://mm10-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://mm10-firebase') return stub(url, 'export const callFn = (...a) => globalThis.__mmStubs.callFn(...a);');
      if (url === 'stub://mm10-snack') return stub(url, 'export const snack = () => {};');
      if (url === 'stub://mm10-session') {
        return stub(url, 'export const fnError = () => null; export const isAuthCode = () => false; export const isAuthErrorText = () => false; export const staffErrorMessage = (_e, p) => p; export const logout = async () => {}; export const cachedStaff = () => null;');
      }
      return nextLoad(url, context);
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 40));
  try {
    clearStaffCaches();
    const { mountMenuManager } = await import(`../../app/src/staff/menu-manager.ts?mm10=${Date.now()}-${Math.random()}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountMenuManager(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await tick();
    assert.equal(fetchedUrls.length, 2, 'slim doc then full doc for the photo');
    assert.ok(fetchedUrls[0].includes('menuPublic'), 'slim public doc is fetched first');
    assert.ok(fetchedUrls[1].includes('menuOverrides'), 'full doc is fetched second for photo bytes');
    assert.match(root.textContent || '', /Test Special/, 'custom item renders');
    const editBtn = root.querySelector('[data-edit-custom="custom_test"]');
    assert.ok(editBtn, 'custom item has an edit control');
    dispose();
  } finally {
    hooks.deregister();
    delete globalThis.__mmStubs;
    clearStaffCaches();
    globalThis.fetch = prev.fetch;
    globalThis.AbortController = prev.AbortController;
    globalThis.sessionStorage = prev.sessionStorage;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.getComputedStyle = prev.getComputedStyle;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.addEventListener = prev.addEventListener;
    globalThis.removeEventListener = prev.removeEventListener;
    dom.window.close();
  }
});

test('mountMenuManager slim-first load: slim 404 with failing full doc surfaces an error instead of an empty catalog (F10 blocker)', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://luna.test/staff/menu' });
  const prev = {
    window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement,
    getComputedStyle: globalThis.getComputedStyle, requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame, addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener, fetch: globalThis.fetch,
    AbortController: globalThis.AbortController, sessionStorage: globalThis.sessionStorage,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.AbortController = dom.window.AbortController;

  const fetchedUrls = [];
  globalThis.fetch = async (url) => {
    fetchedUrls.push(String(url));
    if (String(url).includes('menuPublic')) {
      return { status: 404, ok: false, json: async () => ({}) };
    }
    return { status: 503, ok: false, json: async () => ({}) };
  };
  globalThis.__mmStubs = {
    callFn: async () => ({ success: true }),
  };
  const stub = (url, source) => ({ url, source, format: 'module', shortCircuit: true });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? '';
      const inGraph =
        parent.includes('app/src/staff/menu-manager.ts') ||
        parent.includes('app/src/staff/nav.ts') ||
        parent.includes('app/src/staff/call.ts');
      if (inGraph && specifier === '../kiosk/firebase.ts') return { url: 'stub://mm10b-firebase', shortCircuit: true };
      if (inGraph && specifier === '../kiosk/snackbar.ts') return { url: 'stub://mm10b-snack', shortCircuit: true };
      if (
        (parent.includes('app/src/staff/call.ts') ||
          parent.includes('app/src/staff/nav.ts') ||
          parent.includes('app/src/staff/menu-manager.ts')) &&
        specifier === './session.ts'
      ) {
        return { url: 'stub://mm10b-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://mm10b-firebase') return stub(url, 'export const callFn = (...a) => globalThis.__mmStubs.callFn(...a);');
      if (url === 'stub://mm10b-snack') return stub(url, 'export const snack = () => {};');
      if (url === 'stub://mm10b-session') {
        return stub(url, 'export const fnError = () => null; export const isAuthCode = () => false; export const isAuthErrorText = () => false; export const staffErrorMessage = (_e, p) => p; export const logout = async () => {}; export const cachedStaff = () => null;');
      }
      return nextLoad(url, context);
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 40));
  try {
    clearStaffCaches();
    const { mountMenuManager } = await import(`../../app/src/staff/menu-manager.ts?mm10b=${Date.now()}-${Math.random()}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountMenuManager(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await tick();
    assert.equal(fetchedUrls.length, 2, 'slim probe then full-doc fallback');
    assert.match(root.textContent || '', /Could not load/, 'load failure is surfaced, not cached as an empty catalog');
    const { peekCache } = await import(`../../app/src/staff/cache.ts?mm10b-cache=${Date.now()}`);
    assert.equal(peekCache('menu-config'), null, 'failed load must not cache an empty catalog');
    dispose();
  } finally {
    hooks.deregister();
    delete globalThis.__mmStubs;
    clearStaffCaches();
    globalThis.fetch = prev.fetch;
    globalThis.AbortController = prev.AbortController;
    globalThis.sessionStorage = prev.sessionStorage;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.getComputedStyle = prev.getComputedStyle;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.addEventListener = prev.addEventListener;
    globalThis.removeEventListener = prev.removeEventListener;
    dom.window.close();
  }
});

test('mountMenuManager: an unsaved typed price survives a re-render from another item mutation', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://luna.test/staff/menu' });
  const prev = {
    window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement,
    getComputedStyle: globalThis.getComputedStyle, requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame, addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener, fetch: globalThis.fetch,
    AbortController: globalThis.AbortController, sessionStorage: globalThis.sessionStorage,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.AbortController = dom.window.AbortController;
  globalThis.fetch = async () => ({ status: 200, ok: true, json: async () => ({ fields: {} }) });
  globalThis.__mmStubs = {
    callFn: async (name) => {
      if (name === 'updateMenuOverride') return { success: true, items: { e7: { outOfStock: true } }, customItems: {} };
      return { success: true };
    },
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? '';
      const inGraph = parent.includes('app/src/staff/menu-manager.ts') || parent.includes('app/src/staff/nav.ts') || parent.includes('app/src/staff/call.ts');
      if (inGraph && specifier === '../kiosk/firebase.ts') return { url: 'stub://mm2-firebase', shortCircuit: true };
      if (inGraph && specifier === '../kiosk/snackbar.ts') return { url: 'stub://mm2-snack', shortCircuit: true };
      if ((parent.includes('app/src/staff/call.ts') || parent.includes('app/src/staff/nav.ts') || parent.includes('app/src/staff/menu-manager.ts')) && specifier === './session.ts') {
        return { url: 'stub://mm2-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://mm2-firebase') return { format: 'module', source: 'export const callFn = (...a) => globalThis.__mmStubs.callFn(...a);', shortCircuit: true };
      if (url === 'stub://mm2-snack') return { format: 'module', source: 'export const snack = () => {};', shortCircuit: true };
      if (url === 'stub://mm2-session') return { format: 'module', source: 'export const fnError = () => null; export const isAuthCode = () => false; export const isAuthErrorText = () => false; export const staffErrorMessage = (_e, p) => p; export const logout = async () => {}; export const cachedStaff = () => null;', shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 20));
  try {
    clearStaffCaches();
    const nonce = `mm2=${Date.now()}-${Math.random()}`;
    const { mountMenuManager } = await import(`../../app/src/staff/menu-manager.ts?${nonce}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountMenuManager(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await tick();
    await tick();

    const priceRow = root.querySelector('[data-price-row][data-item-id="c3"]');
    assert.ok(priceRow, 'c3 price row renders');
    const input = priceRow.querySelector('[data-price-input]');
    input.value = '150';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    assert.equal(priceRow.querySelector('[data-save-price]').disabled, false, 'Save enables for the typed price');

    // Toggling a different item out of stock re-renders the whole list.
    root.querySelector('[data-toggle-stock="e7"]')?.click();
    await tick();
    await tick();

    const afterRow = root.querySelector('[data-price-row][data-item-id="c3"]');
    assert.equal(afterRow.querySelector('[data-price-input]').value, '150', 'typed price is not wiped by the re-render');
    assert.equal(afterRow.querySelector('[data-save-price]').disabled, false, 'Save stays enabled for the surviving edit');
    dispose();
  } finally {
    hooks.deregister();
    clearStaffCaches();
    globalThis.fetch = prev.fetch;
    globalThis.AbortController = prev.AbortController;
    globalThis.sessionStorage = prev.sessionStorage;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.getComputedStyle = prev.getComputedStyle;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.addEventListener = prev.addEventListener;
    globalThis.removeEventListener = prev.removeEventListener;
    dom.window.close();
  }
});

test('mountMenuManager keyed patching preserves unchanged cards, focus, search/empty transitions, and delete state', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://luna.test/staff/menu' });
  const prev = {
    window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement,
    getComputedStyle: globalThis.getComputedStyle, requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame, addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener, fetch: globalThis.fetch,
    AbortController: globalThis.AbortController, sessionStorage: globalThis.sessionStorage,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.AbortController = dom.window.AbortController;
  const str = (value) => ({ stringValue: value });
  const num = (value) => ({ integerValue: String(value) });
  const bool = (value) => ({ booleanValue: value });
  const mapVal = (fields) => ({ mapValue: { fields } });
  const doc = (fields) => ({ fields });
  const slimDoc = doc({
    items: mapVal({}),
    customItems: mapVal({
      custom_test: mapVal({
        id: str('custom_test'), name: str('Test Special'), description: str(''),
        price: num(120), sectionId: str('drinks'), hasImage: bool(false),
        createdAt: str('2026-12-04T06:00:00.000Z'), updatedAt: str('2026-12-04T06:00:00.000Z'),
      }),
    }),
  });
  globalThis.fetch = async () => ({ status: 200, ok: true, json: async () => slimDoc });
  globalThis.__mmStubs = {
    callFn: async (name) => {
      if (name === 'updateMenuOverride') return { success: true, items: { e7: { outOfStock: true } } };
      if (name === 'deleteCustomMenuItem') return { success: true, items: {}, customItems: {} };
      return { success: true };
    },
  };
  const stub = (url, source) => ({ url, source, format: 'module', shortCircuit: true });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? '';
      const inGraph = parent.includes('app/src/staff/menu-manager.ts') || parent.includes('app/src/staff/nav.ts') || parent.includes('app/src/staff/call.ts');
      if (inGraph && specifier === '../kiosk/firebase.ts') return { url: 'stub://mm-patch-firebase', shortCircuit: true };
      if (inGraph && specifier === '../kiosk/snackbar.ts') return { url: 'stub://mm-patch-snack', shortCircuit: true };
      if ((parent.includes('app/src/staff/call.ts') || parent.includes('app/src/staff/nav.ts') || parent.includes('app/src/staff/menu-manager.ts')) && specifier === './session.ts') {
        return { url: 'stub://mm-patch-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://mm-patch-firebase') return stub(url, 'export const callFn = (...a) => globalThis.__mmStubs.callFn(...a);');
      if (url === 'stub://mm-patch-snack') return stub(url, 'export const snack = () => {};');
      if (url === 'stub://mm-patch-session') {
        return stub(url, 'export const fnError = () => null; export const isAuthCode = () => false; export const isAuthErrorText = () => false; export const staffErrorMessage = (_e, p) => p; export const logout = async () => {}; export const cachedStaff = () => null;');
      }
      return nextLoad(url, context);
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 30));
  try {
    clearStaffCaches();
    const { mountMenuManager } = await import(`../../app/src/staff/menu-manager.ts?mm-patch=${Date.now()}-${Math.random()}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountMenuManager(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await tick();
    await tick();

    const cardC3 = root.querySelector('[data-menu-item="c3"]');
    const customCard = root.querySelector('[data-menu-item="custom_test"]');
    assert.ok(cardC3 && customCard, 'built-in and custom cards render');

    // Delete confirm replaces only the custom card and restores focus to its delete button.
    const deleteBtn = customCard.querySelector('[data-delete-custom="custom_test"]');
    deleteBtn.focus();
    deleteBtn.click();
    await tick();
    assert.equal(root.querySelector('[data-menu-item="c3"]'), cardC3, 'unchanged card keeps its DOM node');
    const customCard2 = root.querySelector('[data-menu-item="custom_test"]');
    assert.ok(customCard2 && customCard2 !== customCard, 'changed custom card is replaced');
    assert.match(customCard2.textContent || '', /Confirm delete/, 'delete confirm state renders');
    assert.equal(
      dom.window.document.activeElement,
      customCard2.querySelector('[data-delete-custom="custom_test"]'),
      'focus is restored to the delete button after the card swap',
    );

    // Confirming delete removes the card and leaves the rest mounted.
    customCard2.querySelector('[data-delete-custom="custom_test"]').click();
    await tick();
    await tick();
    assert.equal(root.querySelector('[data-menu-item="custom_test"]'), null, 'deleted custom card is removed');
    assert.equal(root.querySelector('[data-menu-item="c3"]'), cardC3, 'other cards stay mounted after delete');

    // Toggle stock on e7: unchanged c3 stays mounted, e7 card is replaced, focus follows e7 toggle.
    const toggleE7 = root.querySelector('[data-toggle-stock="e7"]');
    assert.ok(toggleE7, 'e7 toggle renders');
    toggleE7.focus();
    toggleE7.click();
    await tick();
    await tick();
    assert.equal(root.querySelector('[data-menu-item="c3"]'), cardC3, 'unchanged card stays mounted across a toggle');
    const toggleE7After = root.querySelector('[data-toggle-stock="e7"]');
    assert.ok(toggleE7After && toggleE7After !== toggleE7, 'toggled card is replaced');
    assert.equal(toggleE7After.getAttribute('aria-checked'), 'false', 'toggled card paints out-of-stock state');
    assert.equal(dom.window.document.activeElement, toggleE7After, 'focus follows the toggle button');

    // Search filters to one card while preserving its DOM node, then empty state, then restore.
    const flanCard = [...root.querySelectorAll('[data-menu-item]')].find((el) => /Mango Graham Ice Cream/.test(el.textContent || ''));
    assert.ok(flanCard, 'Mango Graham Ice Cream card renders before search');
    const search = root.querySelector('[data-menu-search]');
    search.value = 'Mango Graham';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(root.querySelectorAll('[data-menu-item]').length, 1, 'search filters to one card');
    assert.equal(root.querySelector('[data-menu-item]'), flanCard, 'surviving search card keeps its DOM node');

    search.value = 'zzzz-no-match';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(root.querySelectorAll('[data-menu-item]').length, 0, 'no-match search clears cards');
    assert.ok(root.querySelector('.smenu__empty'), 'empty state renders');

    search.value = '';
    search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 160));
    assert.ok(root.querySelectorAll('[data-menu-item]').length > 1, 'clearing search restores the catalog');
    assert.ok(root.querySelector('[data-menu-item="c3"]'), 'c3 card renders after the empty/search round trip');
    dispose();
  } finally {
    hooks.deregister();
    delete globalThis.__mmStubs;
    clearStaffCaches();
    globalThis.fetch = prev.fetch;
    globalThis.AbortController = prev.AbortController;
    globalThis.sessionStorage = prev.sessionStorage;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.getComputedStyle = prev.getComputedStyle;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.addEventListener = prev.addEventListener;
    globalThis.removeEventListener = prev.removeEventListener;
    dom.window.close();
  }
});

test('mountMenuManager: a save completing after a new form opened does not close the new form', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://luna.test/staff/menu' });
  const prev = {
    window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement,
    getComputedStyle: globalThis.getComputedStyle, requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame, addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener, fetch: globalThis.fetch,
    AbortController: globalThis.AbortController, sessionStorage: globalThis.sessionStorage,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.AbortController = dom.window.AbortController;
  globalThis.fetch = async () => ({ status: 200, ok: true, json: async () => ({ fields: {} }) });
  let resolveSave;
  globalThis.__mmStubs = {
    callFn: (name) => {
      if (name === 'saveCustomMenuItem') return new Promise((r) => { resolveSave = r; });
      return Promise.resolve({ success: true, customItems: {}, items: {} });
    },
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? '';
      const inGraph = parent.includes('app/src/staff/menu-manager.ts') || parent.includes('app/src/staff/nav.ts') || parent.includes('app/src/staff/call.ts');
      if (inGraph && specifier === '../kiosk/firebase.ts') return { url: 'stub://mm3-firebase', shortCircuit: true };
      if (inGraph && specifier === '../kiosk/snackbar.ts') return { url: 'stub://mm3-snack', shortCircuit: true };
      if ((parent.includes('app/src/staff/call.ts') || parent.includes('app/src/staff/nav.ts') || parent.includes('app/src/staff/menu-manager.ts')) && specifier === './session.ts') {
        return { url: 'stub://mm3-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://mm3-firebase') return { format: 'module', source: 'export const callFn = (...a) => globalThis.__mmStubs.callFn(...a);', shortCircuit: true };
      if (url === 'stub://mm3-snack') return { format: 'module', source: 'export const snack = () => {};', shortCircuit: true };
      if (url === 'stub://mm3-session') return { format: 'module', source: 'export const fnError = () => null; export const isAuthCode = () => false; export const isAuthErrorText = () => false; export const staffErrorMessage = (_e, p) => p; export const logout = async () => {}; export const cachedStaff = () => null;', shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 20));
  const setField = (root, field, value) => {
    const el = root.querySelector(`[data-field="${field}"]`);
    assert.ok(el, `${field} field renders`);
    el.value = value;
    el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  try {
    clearStaffCaches();
    const nonce = `mm3=${Date.now()}-${Math.random()}`;
    const { mountMenuManager } = await import(`../../app/src/staff/menu-manager.ts?${nonce}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountMenuManager(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await tick();
    await tick();

    root.querySelector('[data-act="open-add"]')?.click();
    setField(root, 'name', 'Matcha Test');
    setField(root, 'price', '59');
    root.querySelector('form[data-custom-form]')?.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();

    const closeBtns = [...root.querySelectorAll('[data-act="close-form"]')];
    assert.ok(closeBtns.length >= 2, 'both close affordances render');
    assert.ok(closeBtns.every((b) => b.disabled), 'close affordances are disabled while the save is in flight');

    // Staff opens a fresh form and starts typing while the save is pending.
    root.querySelector('[data-act="open-add"]')?.click();
    setField(root, 'name', 'Replacement Item');

    resolveSave({ success: true, customItems: {}, items: {} });
    await tick();
    await tick();

    const nameAfter = root.querySelector('[data-field="name"]');
    assert.ok(nameAfter, 'the new form is still open');
    assert.equal(nameAfter.value, 'Replacement Item', 'the in-flight save did not clobber the new form');
    dispose();
  } finally {
    hooks.deregister();
    clearStaffCaches();
    globalThis.fetch = prev.fetch;
    globalThis.AbortController = prev.AbortController;
    globalThis.sessionStorage = prev.sessionStorage;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.getComputedStyle = prev.getComputedStyle;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.addEventListener = prev.addEventListener;
    globalThis.removeEventListener = prev.removeEventListener;
    dom.window.close();
  }
});

test('staff router: a screen whose mount throws shows a retry and can still mount', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'https://luna.test/staff/kds' });
  const prev = {
    window: globalThis.window, document: globalThis.document,
    location: globalThis.location, history: globalThis.history,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  globalThis.history = dom.window.history;
  dom.window.scrollTo = () => {};
  globalThis.__routerMounts = { kds: 0 };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? '';
      const inRouter = parent.includes('app/src/staff/router.ts');
      if (inRouter && specifier === './ui.ts') return { url: 'stub://router-ui', shortCircuit: true };
      if (inRouter && specifier === './kds.ts') return { url: 'stub://router-kds-throw', shortCircuit: true };
      if (inRouter && specifier === './dashboard.ts') return { url: 'stub://router-dash', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://router-ui') return { format: 'module', source: 'export const closeAllDialogs = () => {}; export const noteAppNavigation = () => {}; export const setNavigateHook = () => {}; export const esc = (s) => String(s ?? "");', shortCircuit: true };
      if (url === 'stub://router-kds-throw') return { format: 'module', source: 'export const mountKds = (host) => { globalThis.__routerMounts.kds += 1; host.innerHTML = "<h1>partial</h1>"; if (globalThis.__routerMounts.kds === 1) throw new Error("boom"); host.innerHTML = "<h1>KDS OK</h1>"; return () => {}; };', shortCircuit: true };
      if (url === 'stub://router-dash') return { format: 'module', source: 'export const mountDashboard = (host) => { host.innerHTML = "<h1>Dash OK</h1>"; return () => {}; };', shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 20));
  try {
    const { startRouter, stopRouter } = await import('../../app/src/staff/router.ts');
    const host = dom.window.document.getElementById('app');
    startRouter(host, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await tick();
    assert.equal(globalThis.__routerMounts.kds, 1);
    assert.match(host.textContent, /failed to load/, 'a thrown mount surfaces an error state, not a blank screen');
    const retry = host.querySelector('[data-staff-retry]');
    assert.ok(retry, 'retry affordance renders');
    retry.click();
    await tick();
    assert.equal(globalThis.__routerMounts.kds, 2, 'retry remounts instead of being trapped by the same-screen fast path');
    assert.match(host.textContent, /KDS OK/);
    stopRouter();
  } finally {
    hooks.deregister();
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.location = prev.location;
    globalThis.history = prev.history;
    dom.window.close();
  }
});

test('staff router: a stale screen-load failure does not location.assign over a newer navigation', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'https://luna.test/staff/kds' });
  const prev = {
    window: globalThis.window, document: globalThis.document,
    location: globalThis.location, history: globalThis.history,
  };
  const assigned = [];
  const fakeLocation = {
    pathname: '/staff/kds',
    search: '',
    origin: 'https://luna.test',
    href: 'https://luna.test/staff/kds',
    assign: (p) => { assigned.push(p); },
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = fakeLocation;
  globalThis.history = {
    pushState: (_s, _t, url) => { fakeLocation.pathname = url; fakeLocation.href = `https://luna.test${url}`; },
    replaceState: (_s, _t, url) => { fakeLocation.pathname = url; fakeLocation.href = `https://luna.test${url}`; },
  };
  dom.window.scrollTo = () => {};
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? '';
      const inRouter = parent.includes('app/src/staff/router.ts');
      if (inRouter && specifier === './ui.ts') return { url: 'stub://router2-ui', shortCircuit: true };
      if (inRouter && specifier === './kds.ts') return { url: 'stub://router2-kds-reject', shortCircuit: true };
      if (inRouter && specifier === './dashboard.ts') return { url: 'stub://router2-dash', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://router2-ui') return { format: 'module', source: 'export const closeAllDialogs = () => {}; export const noteAppNavigation = () => {}; export const setNavigateHook = () => {}; export const esc = (s) => String(s ?? "");', shortCircuit: true };
      if (url === 'stub://router2-kds-reject') return { format: 'module', source: 'throw new Error("chunk gone");', shortCircuit: true };
      if (url === 'stub://router2-dash') return { format: 'module', source: 'export const mountDashboard = (host) => { host.innerHTML = "<h1>Dash OK</h1>"; return () => {}; };', shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 20));
  try {
    const { startRouter, stopRouter, staffNavigate } = await import('../../app/src/staff/router.ts');
    const host = dom.window.document.getElementById('app');
    startRouter(host, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    // Move on before the KDS chunk failure lands.
    assert.equal(staffNavigate('/staff/dashboard'), true);
    await tick();
    await tick();
    assert.deepEqual(assigned, [], 'the stale failure must not hijack the newer navigation');
    assert.match(host.textContent, /Dash OK/);
    assert.equal(fakeLocation.pathname, '/staff/dashboard');
    stopRouter();
  } finally {
    hooks.deregister();
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.location = prev.location;
    globalThis.history = prev.history;
    dom.window.close();
  }
});

test('staff router: chunk reload is one-shot even when sessionStorage throws', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'https://luna.test/staff/kds' });
  const prev = {
    window: globalThis.window, document: globalThis.document,
    location: globalThis.location, history: globalThis.history,
    sessionStorage: globalThis.sessionStorage,
  };
  globalThis.sessionStorage = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
    removeItem() { throw new Error('blocked'); },
    key() { throw new Error('blocked'); },
    get length() { throw new Error('blocked'); },
  };
  const assigned = [];
  const fakeLocation = {
    pathname: '/staff/kds',
    search: '',
    origin: 'https://luna.test',
    href: 'https://luna.test/staff/kds',
    assign: (p) => { assigned.push(p); },
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = fakeLocation;
  globalThis.history = {
    pushState: (_s, _t, url) => { fakeLocation.pathname = url; fakeLocation.href = `https://luna.test${url}`; },
    replaceState: (_s, _t, url) => { fakeLocation.pathname = url; fakeLocation.href = `https://luna.test${url}`; },
  };
  dom.window.scrollTo = () => {};
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? '';
      const inRouter = parent.includes('app/src/staff/router.ts');
      if (inRouter && specifier === './ui.ts') return { url: 'stub://router3-ui', shortCircuit: true };
      if (inRouter && specifier === './kds.ts') return { url: 'stub://router3-kds-reject', shortCircuit: true };
      if (inRouter && specifier === './dashboard.ts') return { url: 'stub://router3-dash', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://router3-ui') return { format: 'module', source: 'export const closeAllDialogs = () => {}; export const noteAppNavigation = () => {}; export const setNavigateHook = () => {}; export const esc = (s) => String(s ?? "");', shortCircuit: true };
      if (url === 'stub://router3-kds-reject') return { format: 'module', source: 'throw new Error("chunk gone");', shortCircuit: true };
      if (url === 'stub://router3-dash') return { format: 'module', source: 'export const mountDashboard = (host) => { host.innerHTML = "<h1>Dash OK</h1>"; return () => {}; };', shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 20));
  try {
    // Cache-bust: earlier tests resolved /staff/kds to working stubs and the
    // router memoizes loaded screens per module instance.
    const { startRouter, stopRouter, staffNavigate } = await import(`../../app/src/staff/router.ts?storage-blocked=${Date.now()}`);
    const host = dom.window.document.getElementById('app');
    startRouter(host, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await tick();
    await tick();
    // With blocked storage the one-shot marker cannot survive a reload, so
    // the catch must render the mount error directly instead of assign()ing
    // into a fresh document that would loop forever.
    assert.deepEqual(assigned, [], `blocked storage: no automatic reload (host=${JSON.stringify(host.textContent)})`);
    assert.match(host.textContent, /failed to load/, 'the mount-error screen renders on the first failure');
    // RETRY is user-initiated (one deliberate reload), then navigating back
    // to the same broken screen still renders the error instead of looping.
    const retry = host.querySelector('[data-staff-retry]');
    assert.ok(retry, 'retry affordance renders');
    retry.click();
    await tick();
    assert.deepEqual(assigned, ['/staff/kds'], 'retry grants exactly one user-initiated reload');
    assert.equal(staffNavigate('/staff/dashboard'), true);
    await tick();
    assert.equal(staffNavigate('/staff/kds'), true);
    await tick();
    await tick();
    assert.deepEqual(assigned, ['/staff/kds'], 'no further automatic reload under blocked storage');
    assert.match(host.textContent, /failed to load/, 'the mount-error screen renders again');
    stopRouter();
  } finally {
    hooks.deregister();
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.location = prev.location;
    globalThis.history = prev.history;
    globalThis.sessionStorage = prev.sessionStorage;
    dom.window.close();
  }
});

test('mountMenuManager: a failed save landing after a new form opened does not paint its error on the new form', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://luna.test/staff/menu' });
  const prev = {
    window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement,
    getComputedStyle: globalThis.getComputedStyle, requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame, addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener, fetch: globalThis.fetch,
    AbortController: globalThis.AbortController, sessionStorage: globalThis.sessionStorage,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.AbortController = dom.window.AbortController;
  globalThis.fetch = async () => ({ status: 200, ok: true, json: async () => ({ fields: {} }) });
  let resolveSave;
  globalThis.__mmStubs = {
    callFn: (name) => {
      if (name === 'saveCustomMenuItem') return new Promise((r) => { resolveSave = r; });
      return Promise.resolve({ success: true, customItems: {}, items: {} });
    },
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? '';
      const inGraph = parent.includes('app/src/staff/menu-manager.ts') || parent.includes('app/src/staff/nav.ts') || parent.includes('app/src/staff/call.ts');
      if (inGraph && specifier === '../kiosk/firebase.ts') return { url: 'stub://mm4-firebase', shortCircuit: true };
      if (inGraph && specifier === '../kiosk/snackbar.ts') return { url: 'stub://mm4-snack', shortCircuit: true };
      if ((parent.includes('app/src/staff/call.ts') || parent.includes('app/src/staff/nav.ts') || parent.includes('app/src/staff/menu-manager.ts')) && specifier === './session.ts') {
        return { url: 'stub://mm4-session', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://mm4-firebase') return { format: 'module', source: 'export const callFn = (...a) => globalThis.__mmStubs.callFn(...a);', shortCircuit: true };
      if (url === 'stub://mm4-snack') return { format: 'module', source: 'export const snack = () => {};', shortCircuit: true };
      if (url === 'stub://mm4-session') return { format: 'module', source: 'export const fnError = () => null; export const isAuthCode = () => false; export const isAuthErrorText = () => false; export const staffErrorMessage = (_e, p) => p; export const logout = async () => {}; export const cachedStaff = () => null;', shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 20));
  const setField = (root, field, value) => {
    const el = root.querySelector(`[data-field="${field}"]`);
    assert.ok(el, `${field} field renders`);
    el.value = value;
    el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  try {
    clearStaffCaches();
    const nonce = `mm4=${Date.now()}-${Math.random()}`;
    const { mountMenuManager } = await import(`../../app/src/staff/menu-manager.ts?${nonce}`);
    const root = dom.window.document.getElementById('root');
    const dispose = mountMenuManager(root, () => ({ username: 'admin', role: 'admin', isAdmin: true }));
    await tick();
    await tick();

    root.querySelector('[data-act="open-add"]')?.click();
    setField(root, 'name', 'Matcha Test');
    setField(root, 'price', '59');
    root.querySelector('form[data-custom-form]')?.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();

    root.querySelector('[data-act="open-add"]')?.click();
    setField(root, 'name', 'Replacement Item');

    resolveSave({ success: false });
    await tick();
    await tick();

    const nameAfter = root.querySelector('[data-field="name"]');
    assert.ok(nameAfter, 'the new form is still open');
    assert.equal(nameAfter.value, 'Replacement Item', 'the stale failure did not clobber the new form');
    assert.doesNotMatch(root.textContent, /Could not save custom item/, 'the stale failure banner is not painted on the new form');
    dispose();
  } finally {
    hooks.deregister();
    clearStaffCaches();
    globalThis.fetch = prev.fetch;
    globalThis.AbortController = prev.AbortController;
    globalThis.sessionStorage = prev.sessionStorage;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.getComputedStyle = prev.getComputedStyle;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.addEventListener = prev.addEventListener;
    globalThis.removeEventListener = prev.removeEventListener;
    dom.window.close();
  }
});

test('dashboard order tiles badge Cancelled orders instead of presenting them as live', async () => {
  const { orderTile, tileFrom } = await import(`../../app/src/staff/dashboard.ts?tile=${Date.now()}-${Math.random()}`);
  const cancelled = orderTile(tileFrom({
    orderNumber: 'LU-1',
    customerName: 'Ana',
    type: 'Delivery',
    total: 120,
    timestamp: '2026-12-06T04:00:00Z',
    status: 'Cancelled',
  }));
  assert.match(cancelled, /otile__status">Cancelled</, 'a cancelled order is visibly badged');

  const live = orderTile(tileFrom({
    orderNumber: 'LU-2',
    customerName: 'Ana',
    type: 'Delivery',
    total: 120,
    timestamp: '2026-12-06T04:00:00Z',
    status: 'Preparing',
  }));
  assert.doesNotMatch(live, /otile__status/, 'live orders carry no status badge');
});

test('the mirrored staff role boots the workspace but never invents one', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://lunabitesanddelights.web.app/staff/kds' });
  const prevLocalStorage = globalThis.localStorage;
  globalThis.localStorage = dom.window.localStorage;
  try {
    const { cachedStaff, SNAPSHOT_TTL_MS } = await import('../../app/src/staff/session.ts');
    const key = 'luna.staff.session';
    assert.equal(cachedStaff(), null, 'nothing mirrored yet');
    const now = Date.now();

    dom.window.localStorage.setItem(key, JSON.stringify({ username: 'anna', role: 'staff', at: now }));
    assert.deepEqual(cachedStaff(), { username: 'anna', role: 'staff', isAdmin: false });

    dom.window.localStorage.setItem(key, JSON.stringify({ username: 'admin', role: 'admin', at: now }));
    assert.equal(cachedStaff()?.isAdmin, true);

    // A role the rules would not accept must not mount a screen.
    dom.window.localStorage.setItem(key, JSON.stringify({ username: 'anna', role: 'customer', at: now }));
    assert.equal(cachedStaff(), null);
    dom.window.localStorage.setItem(key, JSON.stringify({ role: 'staff', at: now }));
    assert.equal(cachedStaff(), null);
    dom.window.localStorage.setItem(key, '{not json');
    assert.equal(cachedStaff(), null);

    // A9/A4: legacy snapshots without `at` and snapshots older than the TTL
    // read as absent, so a revoked/demoted staffer's months-old record (or a
    // shared tablet's) cannot keep painting the workspace on first frame.
    dom.window.localStorage.setItem(key, JSON.stringify({ username: 'anna', role: 'staff' }));
    assert.equal(cachedStaff(), null, 'legacy snapshot without a timestamp reads as absent');
    dom.window.localStorage.setItem(key, JSON.stringify({ username: 'anna', role: 'staff', at: now - SNAPSHOT_TTL_MS - 1 }));
    assert.equal(cachedStaff(), null, 'snapshot past the TTL reads as absent');
    assert.equal(dom.window.localStorage.getItem(key), null, 'stale snapshot is dropped, not kept for a later clock move');

    // A future timestamp (clock set back / hand-edited storage) must expire
    // the same way: a negative age never trips the TTL test, so the snapshot
    // would otherwise paint the workspace indefinitely. Small skew tolerates.
    dom.window.localStorage.setItem(key, JSON.stringify({ username: 'anna', role: 'staff', at: now + 10 * 365 * 24 * 60 * 60 * 1000 }));
    assert.equal(cachedStaff(), null, 'far-future snapshot reads as absent');
    assert.equal(dom.window.localStorage.getItem(key), null, 'far-future snapshot is dropped');
    dom.window.localStorage.setItem(key, JSON.stringify({ username: 'anna', role: 'staff', at: now + 60_000 }));
    assert.deepEqual(cachedStaff(), { username: 'anna', role: 'staff', isAdmin: false }, 'small future clock skew still reads');
  } finally {
    globalThis.localStorage = prevLocalStorage;
    dom.window.close();
  }
});

test('go() hands staff paths to the router and leaves the rest a real navigation', async () => {
  const { setNavigateHook, go } = await import('../../app/src/staff/ui.ts');
  const seen = [];
  const prevLocation = globalThis.location;
  globalThis.location = { assign: (path) => seen.push(`assign:${path}`) };
  try {
    setNavigateHook((path) => {
      seen.push(`route:${path}`);
      return path.startsWith('/staff/');
    });
    go('/staff/menu');
    go('/kiosk/menu');
    assert.deepEqual(seen, ['route:/staff/menu', 'route:/kiosk/menu', 'assign:/kiosk/menu']);
  } finally {
    setNavigateHook(null);
    globalThis.location = prevLocation;
  }
});

test('a Telegram summary started on one screen stops showing Sending on the next', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="a"></div><div id="b"></div></body></html>', {
    url: 'https://luna.test/staff/dashboard',
  });
  const prev = { window: globalThis.window, document: globalThis.document };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  let resolveReport;
  let reportCalls = 0;
  globalThis.__busyStubs = {
    callFn: () => {
      reportCalls += 1;
      return new Promise((r) => { resolveReport = r; });
    },
    logout: async () => {},
    clearCart: () => {},
    go: () => {},
    snack: () => {},
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/nav.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://busy-firebase', shortCircuit: true };
        if (specifier === '../kiosk/cart.ts') return { url: 'stub://busy-cart', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://busy-snack', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://busy-session', shortCircuit: true };
        if (specifier === './ui.ts') return { url: 'stub://busy-ui', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://busy-firebase') return { format: 'module', source: 'export const callFn = (...a) => globalThis.__busyStubs.callFn(...a);', shortCircuit: true };
      if (url === 'stub://busy-cart') return { format: 'module', source: 'export const cart = { clear: () => globalThis.__busyStubs.clearCart() };', shortCircuit: true };
      if (url === 'stub://busy-snack') return { format: 'module', source: 'export const snack = (...a) => globalThis.__busyStubs.snack(...a);', shortCircuit: true };
      if (url === 'stub://busy-session') return { format: 'module', source: 'export const fnError = () => null; export const isAuthCode = () => false; export const logout = () => globalThis.__busyStubs.logout();', shortCircuit: true };
      if (url === 'stub://busy-ui') return { format: 'module', source: 'export const ERROR="#B3261E", SUCCESS="#1E7A3C", WARNING="#B45309"; export const esc = (s) => String(s ?? ""); export const icon = (n) => `<span>${n}</span>`; export const go = (p) => globalThis.__busyStubs.go(p);', shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  try {
    const { staffNav, bindStaffNav } = await import(`../../app/src/staff/nav.ts?busy=${Date.now()}`);
    const staff = () => ({ username: 'admin', role: 'admin', isAdmin: true });
    const first = dom.window.document.getElementById('a');
    first.innerHTML = staffNav('dashboard', staff());
    const disposeFirst = bindStaffNav(first, staff);
    first.querySelector('button[data-snav="report"]').click();
    assert.equal(reportCalls, 1, 'the send starts');
    assert.equal(first.querySelector('button[data-snav="report"]').getAttribute('aria-busy'), 'true');

    // Navigate: the router tears the first screen down and mounts the next.
    disposeFirst();
    const second = dom.window.document.getElementById('b');
    second.innerHTML = staffNav('kds', staff());
    const disposeSecond = bindStaffNav(second, staff);
    const nextButton = second.querySelector('button[data-snav="report"]');
    assert.equal(nextButton.getAttribute('aria-busy'), 'true', 'the new nav shows the send it inherited');

    resolveReport({ success: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(nextButton.getAttribute('aria-busy'), null, 'the inherited send clears on the screen that is mounted now');
    assert.equal(nextButton.getAttribute('aria-disabled'), null);
    assert.doesNotMatch(second.querySelector('[data-snav-live]')?.textContent ?? '', /Sending/);

    disposeSecond();
  } finally {
    hooks.deregister();
    delete globalThis.__busyStubs;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    dom.window.close();
  }
});

test('syncTelegramBusy swaps the dashboard action glyph out and back', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="dash"></div></body></html>', { url: 'https://luna.test/staff/dashboard' });
  const prev = { window: globalThis.window, document: globalThis.document };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.__busyStubs = { callFn: async () => ({ success: true }), clearCart: () => {}, logout: async () => {}, go: () => {}, snack: () => {} };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes('app/src/staff/nav.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://busy2-firebase', shortCircuit: true };
        if (specifier === '../kiosk/cart.ts') return { url: 'stub://busy2-cart', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://busy2-snack', shortCircuit: true };
        if (specifier === './session.ts') return { url: 'stub://busy2-session', shortCircuit: true };
        if (specifier === './ui.ts') return { url: 'stub://busy2-ui', shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://busy2-firebase') return { format: 'module', source: 'export const callFn = (...a) => globalThis.__busyStubs.callFn(...a);', shortCircuit: true };
      if (url === 'stub://busy2-cart') return { format: 'module', source: 'export const cart = { clear: () => globalThis.__busyStubs.clearCart() };', shortCircuit: true };
      if (url === 'stub://busy2-snack') return { format: 'module', source: 'export const snack = (...a) => globalThis.__busyStubs.snack(...a);', shortCircuit: true };
      if (url === 'stub://busy2-session') return { format: 'module', source: 'export const fnError = () => null; export const isAuthCode = () => false; export const logout = () => globalThis.__busyStubs.logout();', shortCircuit: true };
      if (url === 'stub://busy2-ui') return { format: 'module', source: 'export const ERROR="#B3261E", SUCCESS="#1E7A3C", WARNING="#B45309"; export const esc = (s) => String(s ?? ""); export const icon = (n) => `<span>${n}</span>`; export const go = (p) => globalThis.__busyStubs.go(p);', shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  try {
    const { syncTelegramBusy } = await import(`../../app/src/staff/nav.ts?icon=${Date.now()}-${Math.random()}`);
    const { glyph } = await import('../../app/src/kiosk/icons.ts');
    const scope = dom.window.document.getElementById('dash');
    scope.innerHTML = `<button type="button" class="wcard daction" data-act="telegram"><span class="tint-box"><span class="icon">${glyph('telegram_rounded')}</span></span><span class="daction__title">Daily Summary</span></button>`;
    const glyphEl = scope.querySelector('.tint-box .icon');
    assert.equal(glyphEl.textContent, glyph('telegram_rounded'));

    syncTelegramBusy(scope, true);
    assert.equal(scope.querySelector('.daction__title').textContent, 'Sending...');
    assert.equal(glyphEl.textContent, glyph('hourglass_empty_rounded'), 'busy paint swaps in the hourglass');

    syncTelegramBusy(scope, false);
    assert.equal(scope.querySelector('.daction__title').textContent, 'Daily Summary');
    assert.equal(glyphEl.textContent, glyph('telegram_rounded'), 'completion restores the telegram glyph');
  } finally {
    hooks.deregister();
    delete globalThis.__busyStubs;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    dom.window.close();
  }
});

test('a changed staff identity tears the screen down and drops the previous payloads', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
    url: 'https://luna.test/staff/dashboard',
  });
  const prev = { window: globalThis.window, document: globalThis.document, navigator: globalThis.navigator };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const log = [];
  let emit = () => {};
  const anna = { username: 'anna', role: 'staff', isAdmin: false };
  const ben = { username: 'ben', role: 'staff', isAdmin: false };
  globalThis.__gateStubs = {
    log,
    cached: () => anna,
    current: () => anna,
    watch(fn) { emit = fn; return () => {}; },
  };
  const stub = (url, source) => ({ url, source, format: 'module', shortCircuit: true });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!context.parentURL?.includes('app/src/staff/gate.ts')) return nextResolve(specifier, context);
      const map = {
        '../kiosk/staff-hint.ts': 'stub://identity-hint',
        './cache.ts': 'stub://identity-cache',
        './login.ts': 'stub://identity-login',
        './nav.ts': 'stub://identity-nav',
        './router.ts': 'stub://identity-router',
        './session.ts': 'stub://identity-session',
        './ui.ts': 'stub://identity-ui',
      };
      return map[specifier] ? { url: map[specifier], shortCircuit: true } : nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'stub://identity-hint') return stub(url, 'export const hasStoredStaffUser = () => Promise.resolve(true);');
      if (url === 'stub://identity-cache') return stub(url, 'export const clearStaffCaches = () => globalThis.__gateStubs.log.push("clear");');
      if (url === 'stub://identity-login') return stub(url, 'export const mountLogin = () => { globalThis.__gateStubs.log.push("login"); return () => {}; };');
      if (url === 'stub://identity-nav') return stub(url, 'export const syncStaffRole = () => {};');
      if (url === 'stub://identity-router') {
        return stub(url, 'export const startRouter = () => globalThis.__gateStubs.log.push("start"); export const stopRouter = () => globalThis.__gateStubs.log.push("stop");');
      }
      if (url === 'stub://identity-session') {
        return stub(url, 'export const cachedStaff = () => globalThis.__gateStubs.cached(); export const currentStaff = () => globalThis.__gateStubs.current(); export const watchStaff = (fn) => { globalThis.__gateStubs.watch(fn); return () => {}; };');
      }
      if (url === 'stub://identity-ui') return stub(url, 'export const closeAllDialogs = () => {};');
      return nextLoad(url, context);
    },
  });

  try {
    const { gate } = await import(`../../app/src/staff/gate.ts?identity=${Date.now()}`);
    gate(dom.window.document.getElementById('app'));
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(log, ['start'], 'the mirrored role mounts the workspace straight away');

    emit(ben);
    assert.deepEqual(log, ['start', 'stop', 'clear', 'start'], 'a new staff member starts from an empty cache');
  } finally {
    hooks.deregister();
    delete globalThis.__gateStubs;
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    dom.window.close();
  }
});

test('the KDS card offers Cancel for every open status and hides it once closed', async () => {
  const { renderKdsCard } = await import('../../app/src/staff/kds-view.ts');
  const ctx = { now: Date.now(), checked: new Set(), updating: new Set(), authHalted: false };
  const base = {
    id: 'ord_cancel_probe',
    orderNumber: 'LU-261207-001',
    customerName: 'Ana Reyes',
    type: 'Pickup',
    paymentStatus: 'PAID',
    paymentMethod: 'Cash',
    total: 100,
    items: [{ name: 'Shawarma Wrap', variant: 'Solo', price: 60, quantity: 1 }],
  };
  for (const status of ['Pending', 'Preparing', 'Ready']) {
    assert.match(renderKdsCard({ ...base, status }, ctx), /data-cancel="ord_cancel_probe"/, status);
    assert.match(renderKdsCard({ ...base, status }, ctx), /data-retry-alert="ord_cancel_probe"/, status);
  }
  for (const status of ['Completed', 'Cancelled']) {
    assert.doesNotMatch(renderKdsCard({ ...base, status }, ctx), /data-cancel=/, status);
    assert.doesNotMatch(renderKdsCard({ ...base, status }, ctx), /data-retry-alert=/, status);
  }
});

test('the KDS ALERT action retries the Telegram alert through the staff-only callable', async () => {
  const calls = [];
  const stub = {
    callFn: async (name, params, timeoutSecs) => {
      calls.push({ name, params, timeoutSecs });
      if (name === 'sendOrderNotification') return { success: true, alreadySent: true };
      return { success: true, orders: [feedOrder], scanned: 1, truncated: false };
    },
  };
  const { root, cleanup } = await mountKdsForTest(stub);
  try {
    await new Promise((r) => setTimeout(r, 60));
    const alertButton = root.querySelector('[data-retry-alert="ord_feed1"]');
    assert.ok(alertButton, 'open card offers the retry-alert action');
    alertButton.click();
    await new Promise((r) => setTimeout(r, 60));
    const retry = calls.find((c) => c.name === 'sendOrderNotification');
    assert.ok(retry, 'clicking ALERT calls sendOrderNotification');
    assert.deepEqual(retry.params, { orderDocId: 'ord_feed1', orderNumber: 'LU-FEED1' });
    assert.equal(
      retry.timeoutSecs,
      150,
      'ALERT retry outlives the server-side 120s Telegram budget instead of racing it at exactly 120s',
    );
  } finally {
    cleanup();
  }
});
