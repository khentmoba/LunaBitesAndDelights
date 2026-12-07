import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_FEES_TOTAL, normalizeFeeList } from '../../app/src/kiosk/fees.ts';
import { fetchMenuConfig, syncCartWithOverrides } from '../../app/src/kiosk/menu-overrides.ts';
import { DASHBOARD_SHEET_LIMIT, orderSheetCountLabel } from '../../app/src/staff/dashboard.ts';

test('A5: normalizeFeeList enforces the total fees cap even when individual lines are legal', () => {
  const raw = [
    { label: 'Delivery 1', amount: 20_000 },
    { label: 'Delivery 2', amount: 20_000 },
    { label: 'Delivery 3', amount: 20_000 },
    { label: 'Packaging', amount: 5_000 },
  ];
  const normalized = normalizeFeeList(raw);
  const sum = normalized.reduce((s, f) => s + f.amount, 0);
  assert.ok(sum <= MAX_FEES_TOTAL);
  assert.deepEqual(normalized, [
    { label: 'Delivery 1', amount: 20_000 },
    { label: 'Delivery 2', amount: 20_000 },
    { label: 'Packaging', amount: 5_000 },
  ]);
});

test('A3: fetchMenuConfig throws on server/network error when throwOnError is true and returns empty on 404', async () => {
  const errFetch = async () => new Response('Server error', { status: 500 });
  await assert.rejects(
    () => fetchMenuConfig(errFetch, 'https://example.test/menuOverrides', { throwOnError: true, bypassCache: true }),
    /HTTP 500/,
  );

  const notFoundFetch = async () => new Response('Not found', { status: 404 });
  const empty = await fetchMenuConfig(notFoundFetch, 'https://example.test/menuOverrides', {
    throwOnError: true,
    bypassCache: true,
  });
  assert.deepEqual(empty, { items: {}, customItems: {} });
});

test('fetchMenuConfig times out instead of hanging on a stalled connection', async () => {
  const stalledFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const started = Date.now();
  const empty = await fetchMenuConfig(stalledFetch, 'https://example.test/menuOverrides', {
    bypassCache: true,
    timeoutMs: 20,
  });
  assert.deepEqual(empty, { items: {}, customItems: {} });
  assert.ok(Date.now() - started < 5_000, 'stalled fetch must give up promptly');
  await assert.rejects(
    () => fetchMenuConfig(stalledFetch, 'https://example.test/menuOverrides', { throwOnError: true, bypassCache: true, timeoutMs: 20 }),
    /abort/i,
  );
});

test('dashboard sheet label never presents the capped fetch as a total', () => {
  assert.equal(orderSheetCountLabel(3), '3 total');
  assert.equal(orderSheetCountLabel(DASHBOARD_SHEET_LIMIT - 1), `${DASHBOARD_SHEET_LIMIT - 1} total`);
  assert.equal(orderSheetCountLabel(DASHBOARD_SHEET_LIMIT), `Showing latest ${DASHBOARD_SHEET_LIMIT}`);
  assert.equal(orderSheetCountLabel(DASHBOARD_SHEET_LIMIT + 25), `Showing latest ${DASHBOARD_SHEET_LIMIT}`);
});

test('F3: syncCartWithOverrides resolves custom items before built-in items sharing the same name', () => {
  const custom = {
    id: 'custom_flan_1',
    name: 'Leche Flan',
    description: 'Special',
    price: 65,
    sectionId: 'desserts',
    createdAt: '2026-11-24T00:00:00.000Z',
    updatedAt: '2026-11-24T00:00:00.000Z',
  };
  const baseMenu = [
    { id: 'legacy_flan', name: 'Leche Flan', description: 'Old', emoji: '', price: 45 },
  ];
  const synced = syncCartWithOverrides(
    [{ id: 'c1', menuItemId: 'custom_flan_1', name: 'Leche Flan', emoji: '', imageUrl: '', variant: '', price: 50, quantity: 1 }],
    baseMenu,
    {},
    { custom_flan_1: custom },
  );
  assert.equal(synced.priceChangedCount, 1);
  assert.equal(synced.updated[0].price, 65);
  assert.equal(synced.updated[0].menuItemId, 'custom_flan_1');

  const canonicalized = syncCartWithOverrides(
    [{ id: 'c2', name: 'Leche Flan', emoji: '', imageUrl: '', variant: '', price: 65, quantity: 1 }],
    baseMenu,
    { legacy_flan: { outOfStock: true } },
    { custom_flan_1: custom },
  );
  assert.equal(canonicalized.updated[0].menuItemId, 'custom_flan_1');
});
