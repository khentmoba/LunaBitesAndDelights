import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { MAX_FEES_TOTAL, normalizeFeeList } from '../../app/src/kiosk/fees.ts';
import { fetchMenuConfig, fetchPublicMenuConfig, menuOverridesEndpoint, menuPublicEndpoint, syncCartWithOverrides } from '../../app/src/kiosk/menu-overrides.ts';
import { createSerialQueue } from '../../app/src/staff/menu-manager.ts';
import { DASHBOARD_SHEET_LIMIT, orderSheetCountLabel } from '../../app/src/staff/dashboard.ts';
import { reportViewState } from '../../app/src/staff/reports.ts';
import { kdsCardCacheKey, pruneKdsCardCache, renderKdsCard, renderKdsCardCached } from '../../app/src/staff/kds-view.ts';
import { scrollKeyFor } from '../../app/src/staff/router.ts';
import { normalizeDraft } from '../../app/src/kiosk/handoff.ts';
import { phtDateLabel } from '../../app/src/kiosk/order.ts';

test('F3: normalizeDraft drops a malformed stored idempotencyKey instead of wedging checkout forever', () => {
  // Server placeOrder requires /^[A-Za-z0-9_-]{16,64}$/. A garbage key in a
  // preserved draft (corrupted/hand-edited storage) was kept verbatim:
  // every submit reused it, the server threw invalid-argument, and the
  // client retried with clearPending:false — an infinite loop. Dropping
  // is safe: the server never committed an order under an invalid key.
  for (const bad of ['bad key!', 'short', 'x'.repeat(65), 'has/slash'.repeat(4), 'with space padding ']) {
    const draft = normalizeDraft({ name: 'Juan', idempotencyKey: bad });
    assert.equal(draft.idempotencyKey, undefined, `malformed key ${JSON.stringify(bad.slice(0, 16))} must be dropped`);
  }
  const good = 'AbC_123-'.repeat(4); // 32 chars, server shape
  assert.match(good, /^[A-Za-z0-9_-]{16,64}$/);
  const draft = normalizeDraft({ name: 'Juan', idempotencyKey: good });
  assert.equal(draft.idempotencyKey, good, 'a server-shape key is preserved');
});

test('F6: KDS tel: href carries only digits/+ while the displayed phone stays verbatim', () => {
  // Staff-entered phones are not server-validated (place_order exempts
  // staff), so "0917 123 4567;ext=9" reached the tap-to-call href raw.
  const ctx = { now: Date.now(), checked: new Set(), updating: new Set(), authHalted: false };
  const html = renderKdsCard(
    { id: 'ord_f6', orderNumber: 'LU-F6', customerName: 'Test', customerPhone: '0917 123 4567;ext=9', status: 'Pending', type: 'Walk-In', paymentStatus: 'NOT PAID', paymentMethod: 'Cash', total: 99, items: [] },
    ctx,
  );
  assert.ok(html.includes('href="tel:091712345679"'), `tel href must be digits/+ only, got: ${html.match(/href="tel:[^"]*"/)?.[0] ?? '(no tel link)'}`);
  assert.ok(html.includes('0917 123 4567;ext=9'), 'displayed phone text stays verbatim');
});

test('F9: the staff-console resend date uses UTC+8 arithmetic, not locale-dependent format()', () => {
  // console.ts's phtDateLabelOf previously used format('en-CA') as
  // YYYY-MM-DD; older Safari returns MM/DD/YYYY there, breaking the resend
  // date input's max/clamp. It now delegates to kiosk/order.ts phtDateLabel
  // (pure UTC+8 arithmetic, immune to Intl quirks) — poison Intl to prove
  // the label never consults it.
  const orig = Intl.DateTimeFormat;
  Intl.DateTimeFormat = class { format() { return '12/25/2026'; } formatToParts() { return []; } };
  try {
    // 2026-12-25 01:00 PHT = 2026-12-24 17:00 UTC.
    assert.equal(phtDateLabel(new Date('2026-12-24T17:00:00.000Z')), '2026-12-25');
    assert.equal(phtDateLabel(new Date('2026-12-24T15:59:59.000Z')), '2026-12-24');
  } finally {
    Intl.DateTimeFormat = orig;
  }
});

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
  // Missing doc (404) resolves with a __missingDoc sentinel under throwOnError
  // (never throws), so fetchPublicMenuConfig can fall back to the full doc
  // during rollout without raising in the page.
  const missing = await fetchMenuConfig(notFoundFetch, 'https://example.test/menuOverrides', {
    throwOnError: true,
    bypassCache: true,
  });
  assert.equal(missing.__missingDoc, true);
  const empty = await fetchMenuConfig(notFoundFetch, 'https://example.test/menuOverrides', { bypassCache: true });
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

test('menuPublicEndpoint targets the slim config/menuPublic doc the storefronts read', () => {
  assert.match(menuPublicEndpoint(true), /config\/menuPublic$/);
  assert.match(menuPublicEndpoint(false), /config\/menuPublic$/);
  assert.match(menuOverridesEndpoint(true), /config\/menuOverrides$/, 'full doc endpoint stays for kiosk/staff');
});

test('createSerialQueue runs menu mutations one at a time in submission order', async () => {
  const enqueue = createSerialQueue();
  const order = [];
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const p1 = enqueue(async () => { await delay(30); order.push('first'); return 1; });
  const p2 = enqueue(async () => { order.push('second'); return 2; });
  const p3 = enqueue(async () => { throw new Error('boom'); });
  const p4 = enqueue(async () => { order.push('fourth'); return 4; });
  assert.equal(await p1, 1);
  assert.equal(await p2, 2);
  await assert.rejects(p3, /boom/);
  assert.equal(await p4, 4, 'a rejected mutation must not jam the queue');
  assert.deepEqual(order, ['first', 'second', 'fourth'], 'slow first task still finishes before later tasks apply');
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

const readSrc = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('map confirm keeps pending idempotency state through pin moves', () => {
  // Audit F1: discarding the pending state on a moved pin minted a fresh
  // key on the next submit and duplicated an order the server had already
  // committed. The server now fingerprints fulfilment corrections out of
  // dedupe and persists them while Pending, so the map keeps the state.
  const mapSrc = readSrc('../../app/src/pages/kiosk/map.astro');
  assert.match(mapSrc, /distance: deliveryDistance\(lat, lng\),/);
  assert.doesNotMatch(mapSrc, /pendingDocId: null,\s*pendingNumber: null,\s*pendingCart: undefined/);
});

test('checkout type/payment tiles keep pending idempotency state (no duplicate order after a lost response)', () => {
  // Audit F1: selectCheckoutTile used to clearPending() on a type change
  // (and on GCash->Cash), discarding the key of a possibly-committed order.
  const checkoutSrc = readSrc('../../app/src/pages/kiosk/checkout.astro');
  assert.doesNotMatch(checkoutSrc, /draft\.orderType = tile\.dataset\.value as OrderType;\s*clearPending\(\)/);
  assert.doesNotMatch(checkoutSrc, /if \(draft\.paymentMethod === 'Cash'\) clearPending\(\)/);
});

test('sendOrderNotification reference mismatch is not permission-denied (must not halt the KDS board)', () => {
  // Audit F3: permission-denied is classified as an expired staff session;
  // one ALERT retry on a legacy doc halted the entire kitchen board.
  const notifSrc = readFileSync(new URL('../../functions/src/orders/send_notification.ts', import.meta.url), 'utf8');
  assert.match(notifSrc, /throw new HttpsError\('failed-precondition', 'Order reference mismatch'\)/);
  assert.doesNotMatch(notifSrc, /throw new HttpsError\('permission-denied', 'Order reference mismatch'\)/);
});

test('kiosk menu and cart surface a failed live-menu refresh instead of silently trusting base prices', () => {
  const menuSrc = readSrc('../../app/src/pages/kiosk/menu.astro');
  assert.match(menuSrc, /fetchPublicMenuConfig\(fetch, \{ throwOnError: true, \.\.\.\(opts\.bypassCache \? \{ bypassCache: true \} : \{\}\) \}\)/, 'menu paints from the slim public doc first (B2: refresh passes bypassCache through)');
  assert.match(menuSrc, /fetchMenuConfig\(fetch, undefined, \{ throwOnError: true \}\)/, 'custom-item photos still load lazily from the full doc');
  assert.match(menuSrc, /data-config-warn/);
  assert.match(menuSrc, /Live prices unavailable/);
  // Cart sync reads the slim public projection instead of the full doc.
  const cartSrc = readSrc('../../app/src/pages/kiosk/cart.astro');
  assert.match(cartSrc, /fetchPublicMenuConfig\(fetch, \{ throwOnError: true \}\)/);
  assert.match(cartSrc, /data-config-warn/);
  assert.match(cartSrc, /Live prices unavailable/);
});

test('KDS card renders a POS placeholder phone (N/A) as plain text, not a tel: link', () => {
  const ctx = { now: Date.parse('2026-12-08T10:05:00Z'), checked: new Set(), updating: new Set(), authHalted: false };
  const base = {
    id: 'ord_phone1', orderNumber: 'LU-9', customerName: 'Counter', type: 'Walk-In',
    status: 'Pending', timestamp: '2026-12-08T10:00:00Z', total: 100,
    items: [{ name: 'Wrap', quantity: 1, price: 100 }],
  };
  const placeholder = renderKdsCard({ ...base, customerPhone: 'N/A' }, ctx);
  assert.doesNotMatch(placeholder, /href="tel:/, 'N/A has no digits to dial');
  assert.match(placeholder, /N\/A/, 'the placeholder still shows as text');
  const dialable = renderKdsCard({ ...base, customerPhone: '0917 123 4567' }, ctx);
  // Audit F6: the href is digits-only (raw spaces/semicolons dial garbage);
  // the visible text keeps the staff-typed formatting.
  assert.match(dialable, /href="tel:09171234567"/, 'a real number still links, digit-normalized');
  assert.match(dialable, /<span>0917 123 4567<\/span>/, 'displayed phone stays verbatim');
});

test('GCash checkout sessions offer GCash only (no PayMaya recorded as GCash)', () => {
  const checkoutSrc = readSrc('../../functions/src/payments/create_checkout.ts');
  assert.match(checkoutSrc, /payment_method_types: \['gcash'\]/);
  assert.doesNotMatch(checkoutSrc, /payment_method_types: \[[^\]]*paymaya/);
});

test('cart render patches quantity rows in place and restores stepper focus on rebuild', () => {
  const cartSrc = readSrc('../../app/src/pages/kiosk/cart.astro');
  // Fast path: quantity-only changes patch text/disabled in place (no rebuild).
  assert.match(cartSrc, /sameShape/);
  assert.match(cartSrc, /qtyEl\.textContent !== nextQty/);
  // Shape check also catches live-sync renames (same id, new name/variant/image)
  // so the slip never keeps stale names/aria-labels after cart.replace.
  assert.match(cartSrc, /nameEl\.textContent !== item\.name/);
  assert.match(cartSrc, /variantEl/);
  // Disabling the focused "+" at quantity 99 lands focus on "−", not body.
  assert.match(cartSrc, /wasFocused && up\.disabled/);
  // Rebuild fallback (add/remove) still restores focus for keyboard/switch users.
  assert.match(cartSrc, /document\.activeElement/);
  assert.match(cartSrc, /closest<HTMLElement>\('\[data-step\]'\)/);
  assert.match(cartSrc, /\.focus\(\{ preventScroll: true \}\)/);
});

test('menu card "From" uses one shared helper for SSR and the client patch', () => {
  const menuSrc = readSrc('../../app/src/pages/kiosk/menu.astro');
  assert.match(menuSrc, /const from = hasFromPrice\(item\)/);
  assert.match(menuSrc, /const from = hasFromPrice\(eff\)/);
  // Client patch keeps the visible span in lockstep with the aria-label,
  // creating it when SSR omitted it and removing it when no longer from.
  assert.match(menuSrc, /span\.className = 'card__from'/);
  assert.match(menuSrc, /fromEl\.remove\(\)/);
});

test('menu-manager targeted render skips reconcile after a fallback rebuild', () => {
  const mmSrc = readSrc('../../app/src/staff/menu-manager.ts');
  assert.match(mmSrc, /let rebuilt = false/);
  assert.match(mmSrc, /if \(!rebuilt\) \{/);
  // Ordered id compare so reorder-only changes restage the group's cards.
  assert.match(mmSrc, /presentIds\.every\(\(id, i\) => id === wantedIds\[i\]\)/);
});

test('customer receipts are not destroyed by the 2-minute kiosk idle reset', () => {
  const receiptSrc = readSrc('../../app/src/pages/kiosk/receipt.astro');
  assert.match(receiptSrc, /r\.isWalkIn \? undefined : 30 \* 60 \* 1000/);
});

test('reportViewState keeps cached data on screen when a refresh fails', () => {
  assert.equal(reportViewState(true, null, true), 'loading');
  assert.equal(reportViewState(false, 'offline', true), 'data', 'cached payload survives a failed background refresh');
  assert.equal(reportViewState(false, 'offline', false), 'error', 'no payload yet still shows the error panel');
  assert.equal(reportViewState(false, null, false), 'data');
});

test('report data presence is scoped to the requested cache key', () => {
  const src = readSrc('../../app/src/staff/reports.ts');
  assert.match(src, /let dataKey: string \| undefined;/);
  assert.match(src, /if \(key !== dataKey\) hasData = false;/, 'switching preset/range drops the previous key figures');
  assert.match(src, /dataKey = key;/, 'successful loads record which key their data belongs to');
});

test('kds card cache key tracks signature, minute bucket, checked, and busy state', () => {
  const base = {
    id: 'ord_cache1', orderNumber: 'LU-1', customerName: 'Bea', type: 'Pickup',
    status: 'Pending', timestamp: '2026-12-08T10:00:00Z', total: 120,
    items: [{ name: 'Wrap', quantity: 2, price: 60 }],
  };
  const ctx = { now: Date.parse('2026-12-08T10:05:10Z'), checked: new Set(), updating: new Set(), authHalted: false };
  const key = kdsCardCacheKey(base, ctx);
  // Same minute bucket: re-render is skipped across publishes.
  assert.equal(kdsCardCacheKey(base, { ...ctx, now: Date.parse('2026-12-08T10:05:50Z') }), key);
  // Next minute, a status change, a checked item, and busy state each bust it.
  assert.notEqual(kdsCardCacheKey(base, { ...ctx, now: Date.parse('2026-12-08T10:06:10Z') }), key);
  assert.notEqual(kdsCardCacheKey({ ...base, status: 'Preparing' }, ctx), key);
  assert.notEqual(kdsCardCacheKey(base, { ...ctx, checked: new Set(['ord_cache1_0']) }), key);
  assert.notEqual(kdsCardCacheKey(base, { ...ctx, updating: new Set(['ord_cache1']) }), key);

  const cache = new Map();
  const html = renderKdsCardCached(base, ctx, cache);
  assert.match(html, /LU-1/);
  assert.equal(renderKdsCardCached(base, ctx, cache), html, 'unchanged order reuses its rendered card');
  pruneKdsCardCache(cache, []);
  assert.equal(cache.size, 0, 'entries for orders off the board are pruned');
});

test('fetchPublicMenuConfig falls back to the full doc only when the slim doc is missing (404)', async () => {
  const calls = [];
  const missingSlim = async (url) => {
    calls.push(String(url));
    return new Response('Not found', { status: 404 });
  };
  const empty = await fetchPublicMenuConfig(missingSlim);
  assert.deepEqual(empty, { items: {}, customItems: {} });
  assert.ok(calls.some((u) => u.includes('menuPublic')), 'slim endpoint is tried first');
  assert.ok(calls.some((u) => u.includes('menuOverrides')), 'missing slim doc falls back to the full doc (rollout window)');

  calls.length = 0;
  const verifiedEmptySlim = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ fields: { items: { mapValue: { fields: {} } }, customItems: { mapValue: { fields: {} } } } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const verified = await fetchPublicMenuConfig(verifiedEmptySlim);
  assert.deepEqual(verified, { items: {}, customItems: {} });
  assert.ok(!calls.some((u) => u.includes('menuOverrides')), 'verified-empty slim doc is trusted without a double read');
});

test('kiosk service worker does not count fonts/images against the navigation budget', async () => {
  const swSrc = readSrc('../../app/public/kiosk/kiosk-sw.js');
  const store = new Map();
  const seed = (url) => store.set(url, true);
  for (let i = 0; i < 12; i++) seed(`https://example.test/kiosk/page${i}/`);
  for (let i = 0; i < 20; i++) seed(`https://example.test/kiosk/images/dish${i}.webp`);
  seed('https://example.test/kiosk/fonts/bricolage.woff2');
  const cache = {
    put: async (req) => { store.set(req.url, true); },
    match: async (req) => (store.has(req.url) ? { url: req.url } : undefined),
    keys: async () => [...store.keys()].map((url) => ({ url })),
    delete: async (k) => { store.delete(k.url); },
  };
  const ctx = vm.createContext({
    self: { addEventListener: () => {} },
    location: { origin: 'https://example.test' },
    caches: { open: async () => cache },
    URL, Promise, console,
  });
  vm.runInContext(swSrc, ctx);
  assert.equal(ctx.isKioskNav('/kiosk/menu/'), true);
  assert.equal(ctx.isKioskNav('/kiosk/fonts/bricolage.woff2'), false);
  assert.equal(ctx.isKioskNav('/kiosk/images/dish1.webp'), false);

  await ctx.cacheAndPrune({ url: 'https://example.test/kiosk/cart/' }, {}, true);
  const urls = [...store.keys()];
  assert.equal(urls.filter((u) => u.includes('/kiosk/images/')).length, 20, 'asset entries survive nav pruning');
  assert.ok(urls.includes('https://example.test/kiosk/fonts/bricolage.woff2'), 'fonts survive nav pruning');
  assert.equal(
    urls.filter((u) => /\/kiosk\/page\d+\//.test(u) || u.endsWith('/kiosk/cart/')).length,
    12,
    'navigation entries stay within the 12-entry budget',
  );
  assert.ok(!urls.includes('https://example.test/kiosk/page0/'), 'oldest navigation entry is the one evicted');
});

test('storefront override fetches clear their abort timers when the fetch settles', () => {
  for (const file of ['home-overrides.js', 'menu-overrides.js']) {
    const src = readSrc(`../../app/src/storefront/${file}`);
    assert.match(src, /\.finally\(function\(\)\{if\(t\)clearTimeout\(t\)\}\)/, `${file} clears the 8s abort timer`);
    assert.match(src, /var t=c\?setTimeout/, `${file} keeps the timer id`);
  }
});

test('B2: kiosk menu refreshes live prices/stock on bfcache restore and tab-visible', () => {
  const src = readSrc('../../app/src/pages/kiosk/menu.astro');
  assert.match(src, /const refreshLiveConfig = \(\) => \{/, 'menu defines a throttled live-config refresh');
  assert.match(src, /overridesReady = fetchLiveConfig\(\{ bypassCache: true \}\);/, 'refresh re-fetches bypassing the slim cache');
  assert.match(src, /addEventListener\('pageshow', \(e\) => \{ if \(e\.persisted\) refreshLiveConfig\(\); \}\);/, 'bfcache restore triggers the refresh');
  assert.match(src, /addEventListener\('visibilitychange', \(\) => \{ if \(!document\.hidden\) refreshLiveConfig\(\); \}\);/, 'tab-visible triggers the refresh');
  assert.match(src, /if \(now - lastLiveFetchAt < 30_000\) return;/, 'refresh is throttled, not per-event');
  assert.match(src, /let lastLiveFetchAt = 0;/, 'the throttle starts unanchored so the first restore/visible always refreshes (D11)');
});

test('B3: storefront override scripts refresh prices/stock on bfcache restore and tab-visible', () => {
  for (const file of ['home-overrides.js', 'menu-overrides.js']) {
    const src = readSrc(`../../app/src/storefront/${file}`);
    assert.match(src, /var loadOverrides=function\(bypass\)\{var cachedSlim=bypass\?null:readSlimCache\(\);/, `${file} initial load honors the slim cache, refresh bypasses it`);
    assert.match(src, /var refreshOverrides=function\(\)\{var now=Date\.now\(\);if\(now-lastSlimFetchAt<60000\)return;lastSlimFetchAt=now;loadOverrides\(true\)\}/, `${file} refresh is throttled`);
    assert.match(src, /addEventListener\('pageshow',function\(e\)\{if\(e\.persisted\)refreshOverrides\(\)\}\);/, `${file} bfcache restore triggers the refresh`);
    assert.match(src, /addEventListener\('visibilitychange',function\(\)\{if\(!document\.hidden\)refreshOverrides\(\)\}\)/, `${file} tab-visible triggers the refresh`);
    assert.match(src, /if\(e\.persisted\)refreshOverrides\(\)/, `${file} persisted pageshow triggers the refresh`);
  }
});

test('B3: storefront override refresh re-shows restocked rows and never duplicates custom rows', () => {
  for (const file of ['home-overrides.js', 'menu-overrides.js']) {
    const src = readSrc(`../../app/src/storefront/${file}`);
    assert.match(src, /if\(li\.style\.display==='none'\)\{li\.style\.display='';li\.removeAttribute\('aria-hidden'\)/, `${file} a restocked row is unhidden on refresh`);
    // D2: existing custom rows are updated (repriced / hidden when OOS),
    // never skipped wholesale; the section loop restores containers too.
    assert.match(src, /var it=null;for\(var k=0;k<list\.length;k\+\+\)\{if\(list\[k\]&&list\[k\]\.id===id\)\{it=list\[k\];break\}\}/, `${file} looks up the fresh custom entry for an existing row`);
    assert.match(src, /if\(!it\|\|it\.oos\|\|it\.price<=0\|\|it\.name\.length<2\)\{li\.style\.display='none';li\.setAttribute\('aria-hidden','true'\)/, `${file} hides a custom row that went out of stock (or was deleted)`);
    assert.match(src, /if\(any\)\{if\(ul\.style\.display==='none'\)ul\.style\.display='';/, `${file} unhides a section container when a row is visible again`);
    assert.match(src, /if\(!id\|\|id\.indexOf\('custom_'\)!==0\)return;/, `${file} deleted custom_* rows fall through to the hide branch (D8)`);
    assert.match(src, /prev\.style\.display='';prev=prev\.previousElementSibling/, `${file} restores the section note alongside the container`);
  }
  assert.match(
    readSrc('../../app/src/storefront/home-overrides.js'),
    /var pr0=li\.querySelector\('\.row__price'\);if\(pr0&&pr0\.textContent!=='\\u20b1'\+it\.price\)\{pr0\.textContent='\\u20b1'\+it\.price;changed=!0\}/,
    'home-overrides reprices an existing custom row on refresh',
  );
  assert.match(
    readSrc('../../app/src/storefront/menu-overrides.js'),
    /var pr=li\.querySelector\('\.row__price'\);if\(pr\)pr\.textContent='\\u20b1'\+it\.price\}/,
    'menu-overrides reprices an existing custom row on refresh',
  );
});

test('R1: checkout and GCash warn before placing/paying when storage cannot persist the handoff', () => {
  const checkout = readSrc('../../app/src/pages/kiosk/checkout.astro');
  assert.match(checkout, /if \(!storageWorks\(\)\) \{/, 'checkout probes storage on mount');
  assert.match(checkout, /Screenshot your order details before confirming and show them to staff/, 'checkout warns the shopper to screenshot order details before confirming (D7)');

  const gcash = readSrc('../../app/src/pages/kiosk/gcash.astro');
  assert.match(gcash, /const storageBlocked = !storageWorks\(\);/, 'GCash probes storage on mount');
  assert.match(gcash, /screenshot this order number now\. You won’t see a receipt screen after paying/, 'GCash warns in the always-visible summary, not the cleared alert (D1)');
});

test('B5: POS checkout confirm stays disabled until the staff role resolves', () => {
  const src = readSrc('../../app/src/pages/kiosk/checkout.astro');
  assert.match(src, /let staffHintYes = false;/, 'checkout tracks the stored-staff hint separately from resolution');
  assert.match(src, /confirmBtn\.disabled = blocked \|\| loading \|\| staffHintPending \|\| \(staffHintYes && !staffResolved\);/, 'confirm is gated while the staff hint is pending and while a stored staff user’s role is unresolved (D13)');
  assert.match(src, /let staffHintPending = true;/, 'the hint-pending hold starts engaged');
  assert.match(src, /staffHintPending = false;\s+staffHintYes = stored;/, 'the hint settles the hold as soon as the probe resolves');
  assert.match(src, /staffHintYes = stored;\s+if \(stored\) renderForm\(\);/, 'the hint applies as soon as the stored-user probe resolves');
  assert.match(src, /if \(staffHintPending \|\| \(staffHintYes && !staffResolved\)\) \{\s+snack\('Checking staff session/, 'submit() re-checks the gate instead of trusting the disabled attribute (D5/D13)');
  assert.match(src, /setTimeout\(\(\) => \{\s+if \(!staffResolved\) \{\s+staffResolved = true;/, 'a hung staff verification resolves as customer after a bounded wait (D5)');
});

test('PERF-4: storefront override scripts cache the slim config in sessionStorage', () => {
  for (const file of ['home-overrides.js', 'menu-overrides.js']) {
    const src = readSrc(`../../app/src/storefront/${file}`);
    assert.match(src, /SLIM_CACHE_KEY='luna\.storefront\.menuConfig'/, `${file} mirrors the slim doc under a stable session key`);
    assert.match(src, /SLIM_CACHE_TTL=60000/, `${file} bounds the mirror with a 1-minute TTL (parity with the kiosk cache, audit L3)`);
    assert.match(src, /sessionStorage\.getItem\(SLIM_CACHE_KEY\)/, `${file} reads the mirror before fetching`);
    assert.match(src, /sessionStorage\.setItem\(SLIM_CACHE_KEY/, `${file} writes fresh slim docs to the mirror`);
    assert.match(src, /p\.doc&&p\.doc\.fields/, `${file} only trusts a well-formed cached doc`);
  }
});

test('storefront photo loader backs off after a failure instead of re-downloading on every peek', () => {
  const src = readSrc('../../app/src/storefront/home-overrides.js');
  assert.match(src, /window\.__lunaMenuPhotosPromise=null/, 'timeout/failure clears the cached promise');
  assert.match(src, /photosFailedAt=Date\.now\(\)/, 'the failure time is recorded');
  assert.match(src, /Date\.now\(\)-photosFailedAt<60000/, 'peeks within the backoff window skip the refetch');
  assert.match(src, /signal:ctl\?ctl\.signal:undefined/, 'photo fetch is abortable');
  assert.match(src, /ctl\.abort\(\)/, 'timeout aborts the underlying fetch');
  const tallySrc = readSrc('../../app/src/storefront/home-tally.js');
  assert.match(tallySrc, /row\.setAttribute\('data-photo-pending','1'\)/, 'pending flag survives a photo load that applied nothing');
});

test('kiosk menu mirrors full-doc photos in sessionStorage so revisits skip the re-download', () => {
  const src = readSrc('../../app/src/pages/kiosk/menu.astro');
  assert.match(src, /PHOTOS_CACHE_KEY\s*=\s*'luna\.kiosk\.menuPhotos'/, 'photos mirror key is stable');
  assert.match(src, /readPhotosMirror\(\)/, 'the slim load checks the mirror before fetching the full doc');
  assert.match(src, /mirrored\.idsKey === idsKey/, 'the mirror is only used while the custom-id set matches');
  assert.match(src, /writePhotosMirror\(idsKey, withPhotos\.customItems\)/, 'fresh full-doc photos are mirrored');
});

test('phone ordering pages pause the inactivity wipe while hidden', () => {
  const src = readSrc('../../app/src/pages/kiosk/menu.astro');
  assert.match(
    src,
    /watchInactivity\(undefined, \{ pauseWhenHidden: true \}\)/,
    'menu.astro must not burn the idle window in a backgrounded phone tab',
  );
  // B-1/D1: cart, map and checkout are the personal-phone order-entry steps —
  // the 2-minute shared-kiosk default wiped half-filled orders on a still
  // phone (reading pause = no pointermove). All three get a 15-minute
  // foreground window (still pausing while hidden).
  for (const page of ['cart', 'checkout', 'map']) {
    const pageSrc = readSrc(`../../app/src/pages/kiosk/${page}.astro`);
    assert.match(
      pageSrc,
      /watchInactivity\(15 \* 60 \* 1000, \{ pauseWhenHidden: true \}\)/,
      `${page}.astro must use the 15-minute personal-phone idle window`,
    );
  }
});

test('kiosk menu refuses card taps and storefront picks when the live config fetch fails', () => {
  const src = readSrc('../../app/src/pages/kiosk/menu.astro');
  assert.match(src, /return null;\n\s*\}\);/, 'a failed config refresh resolves to null, not a verified empty config');
  assert.match(src, /if \(!config\) \{\n\s*toast\('Could not load live prices/, 'card taps and picks bail out with a toast on null config');
});

test('kiosk menu retries the live config fetch on the next tap after a failure', () => {
  const src = readSrc('../../app/src/pages/kiosk/menu.astro');
  assert.match(src, /async function liveConfigOrRetry\(\)/, 'taps/picks route through a retrying loader');
  assert.match(src, /overridesReady = fetchLiveConfig\(\);/, 'a null config re-runs the fetch instead of refusing for the page lifetime');
  assert.equal(src.split('await liveConfigOrRetry()').length - 1, 2, 'both card taps and storefront picks retry');
});

test('staff edit of an unknown-server-photo item omits the photo key instead of deleting it', () => {
  const managerSrc = readSrc('../../app/src/staff/menu-manager.ts');
  assert.match(managerSrc, /formImageUnknownServerPhoto = !item\.imageDataUrl && item\.hasImage === true;/);
  assert.match(
    managerSrc,
    /\.\.\.\(savingImageUnknownServerPhoto && !savingImageDataUrl/,
    'save omits imageDataUrl for an unknown-but-present server photo (server preserves it when the key is absent)',
  );
  const overridesSrc = readSrc('../../app/src/kiosk/menu-overrides.ts');
  assert.match(overridesSrc, /hasImage: true/, 'slim merge retains the unknown-photo flag');
});

test('menu photo compression never falls through to full decode for big files when the bitmap probe fails', () => {
  const managerSrc = readSrc('../../app/src/staff/menu-manager.ts');
  // A failed createImageBitmap probe must not fall through to the <img> path
  // for large files: the pixel check there runs only AFTER full decode.
  assert.match(managerSrc, /if \(file\.size > 2 \* 1024 \* 1024\)/);
  assert.match(managerSrc, /Could not read that image file\. Please try a smaller photo\./);
});

test('kiosk menu waits for live overrides before opening an item sheet', () => {
  const src = readSrc('../../app/src/pages/kiosk/menu.astro');
  assert.match(src, /await overridesReady;/);
  assert.match(src, /if \(card\.hidden\) return;/, 'a card hidden by fresh overrides no longer opens');
});

test('storefront picks stay in the URL until the live config loads', () => {
  const src = readSrc('../../app/src/pages/kiosk/menu.astro');
  const start = src.indexOf('async function applyPicks()');
  assert.ok(start >= 0, 'applyPicks exists');
  const body = src.slice(start, src.indexOf('showSection(kioskSession.category())', start));
  const loadAt = body.indexOf('await liveConfigOrRetry()');
  const stripAt = body.indexOf("params.delete('pick')");
  const resolveAt = body.indexOf('resolvePicks(picks');
  assert.ok(loadAt >= 0 && stripAt > loadAt, 'the ?pick= strip must run only after the live config succeeds, so a failed fetch leaves the picks recoverable');
  assert.ok(resolveAt > stripAt, 'picks still strip in the same tick that applies them, so a reload cannot double-add');
});

test('staff router restores scroll position for query-string paths', () => {
  // Behavior, not source shape (A8): the scroll key strips the query string
  // so a save under the pathname finds the restore under a ?search URL.
  assert.equal(scrollKeyFor('/staff/kds'), '/staff/kds');
  assert.equal(scrollKeyFor('/staff/kds?tab=ready'), '/staff/kds');
  assert.equal(scrollKeyFor('/staff/dashboard?range=7d'), '/staff/dashboard');
  assert.equal(scrollKeyFor('/staff/kds?'), '/staff/kds');
});

test('dashboard recent-orders empty state is not scoped to today', () => {
  const src = readSrc('../../app/src/staff/dashboard.ts');
  assert.doesNotMatch(src, /No orders yet today/, 'recent orders come from the multi-day active list, so the empty state must not claim today');
  assert.match(src, /No recent orders/, 'empty state labels the recent list it actually shows');
});

test('GCash cancel keeps the placed order pending instead of claiming none was saved', () => {
  const gcashSrc = readSrc('../../app/src/pages/kiosk/gcash.astro');
  // Backing out (cancel) keeps the idempotency state so a retry dedupes; the
  // failed-precondition bounce is the one path that must clear it, or the
  // resubmit dedupes back to the stale order and loops forever. The cancel
  // path now verifies on the server first (M-1), then proceeds to checkout.
  const cancelBlock = gcashSrc.slice(gcashSrc.indexOf('function proceedToCancel'), gcashSrc.indexOf('function proceedToCancel') + 1200);
  assert.doesNotMatch(cancelBlock, /pendingDocId: null/, 'cancel-back must keep idempotency state so a retry dedupes');
  const verifyBlock = gcashSrc.slice(gcashSrc.indexOf('async function cancelAfterVerify'), gcashSrc.indexOf('async function cancelAfterVerify') + 2000);
  assert.match(verifyBlock, /verifyCheckoutPayment/, 'cancel must confirm unpaid on the server before converting');
  assert.match(verifyBlock, /if \(res\.paid === true\)/, 'a paid session must take the receipt path, never the conversion');
  // Terminal verify codes (2026-12-12 audit): not-found / permission-denied /
  // invalid-argument will NEVER succeed on retry, so they must not trap the
  // shopper on this page for the handoff's 2h life. Transient failures
  // (unavailable/internal/network) keep blocking so a possibly-paid order is
  // never converted to Cash.
  // permission-denied is NOT terminal (round 1, D3): the server throws it
  // before any session fetch when proof is missing, and a paid session can
  // still exist. The server now short-circuits already-PAID orders before
  // its access check and maps a lagging PayMongo fetch to `unavailable`,
  // so only malformed-id `invalid-argument` and missing-order-doc
  // `not-found` are safe to treat as "no paid session can exist".
  assert.match(gcashSrc, /TERMINAL_VERIFY_CODES = new Set\(\['not-found', 'invalid-argument'\]\)/, 'terminal verify codes are enumerated (permission-denied excluded)');
  assert.match(verifyBlock, /catch \(e\) \{[\s\S]{0,600}TERMINAL_VERIFY_CODES\.has\(verifyErrorCodeOf\(e\)\)/, 'terminal codes allow cancel instead of blocking forever');
  assert.match(verifyBlock, /proceedToCancel\(\);\s*return;/, 'terminal-code branch proceeds to cancel');
  assert.match(verifyBlock, /setVerifyError\('Unable to verify payment right now/, 'transient failures keep the block with a retry prompt');
  assert.match(gcashSrc, /delete rest\.idempotencyKey/, 'price/expiry bounce clears the stale key so the next submit mints a fresh order');
  const checkoutSrc = readSrc('../../app/src/pages/kiosk/checkout.astro');
  assert.doesNotMatch(checkoutSrc, /No order was saved/);
  const cancelSrc = readSrc('../../app/src/pages/payment/cancel/index.astro');
  assert.doesNotMatch(cancelSrc, /no order was saved/);
});

test('customer callables outlive their 120s server timeouts on every client path', () => {
  // CODING_STANDARDS.md ("client outlives server"): every customer-facing
  // callable runs with timeoutSeconds 120 on the server, so the browser
  // deadline must exceed it or a slow cold instance commits after the
  // client already reported failure (the staff paths pinned this already).
  const gcashSrc = readSrc('../../app/src/pages/kiosk/gcash.astro');
  assert.match(gcashSrc, /verifyCheckoutPayment[\s\S]{0,400}\},\s*150\);/, 'verifyCheckoutPayment (cancel) client deadline beats the 120s server timeout');
  assert.match(gcashSrc, /createCheckoutSession[\s\S]{0,1400}\},\s*150\)/, 'createCheckoutSession client deadline beats the 120s server timeout');
  assert.match(gcashSrc, /verifyCheckoutPayment[\s\S]{0,400}\},\s*150\);[\s\S]*verifyCheckoutPayment/, 'both verify sites use 150s');
  assert.equal((gcashSrc.match(/\},\s*150\)[,;]/g) ?? []).length, 3, 'all three GCash call sites use 150s');

  const feedbackSrc = readSrc('../../app/src/kiosk/feedback.ts');
  assert.match(feedbackSrc, /submitFeedback[\s\S]{0,400}\},\s*150\);/, 'kiosk submitFeedback client deadline beats the 120s server timeout');

  const noteDialogSrc = readSrc('../../app/src/storefront/note-dialog.js');
  assert.match(noteDialogSrc, /\},\s*150000\)/, 'storefront note abort deadline beats the 120s server timeout');

  const receiptSrc = readSrc('../../app/src/kiosk/receipt-status.ts');
  assert.match(receiptSrc, /getOrderStatus[\s\S]{0,120}\},\s*150\)/, 'receipt poller deadline outlives the 120s server timeout (fleet convention); single-flight poll + disabled Refresh keep it safe');
});

test('paymongo webhook secret is exported from the functions entry point', () => {
  const entrySrc = readSrc('../../functions/src/index.ts');
  // firebase-tools discovers bound secrets through the entry-point module
  // graph; a secret bound only via a deep import may never be provisioned
  // into the deployed webhook function (GCash stays dormant until this AND
  // the sandbox E2E pass — see docs/DEPLOYMENT_STATE.md §8).
  assert.match(entrySrc, /export \{[^}]*paymongoWebhookSecret[^}]*\} from '\.\/secrets';/, 'paymongoWebhookSecret re-exported from the entry point');
});

test('dashboard View-all sheet tells staff when a refresh raced it', () => {
  const src = readSrc('../../app/src/staff/dashboard.ts');
  assert.match(src, /Refreshing orders — tap View all again/);
});

test('staff session sentinel: known-signed-out (null) never resurrects the cached snapshot (F6)', () => {
  const sessionSrc = readSrc('../../app/src/staff/session.ts');
  // currentStaff and the bind-retry preserved read must distinguish "unknown
  // yet" (undefined) from "known signed-out" (null) — the ?? form conflated
  // them and re-painted staff from a leftover snapshot after sign-out.
  assert.match(sessionSrc, /export const currentStaff = \(\): Staff \| null => \(current === undefined \? cachedStaff\(\) : current\);/);
  assert.doesNotMatch(sessionSrc, /current \?\? cachedStaff\(\)/);
  assert.match(sessionSrc, /const preserved = current === undefined \? cachedStaff\(\) : current;/);
  // The unknown-yet branch still falls back to the snapshot (offline cold load).
  assert.match(sessionSrc, /let current: Staff \| null \| undefined;/);
  assert.match(sessionSrc, /if \(current !== undefined\) fn\(current\);/);
});

test('staff dialog teardown also closes the fee sheet', () => {
  const uiSrc = readSrc('../../app/src/staff/ui.ts');
  assert.match(uiSrc, /closeAllDialogs\(\): void \{\n\s*\/\/[^}]*closeFeeSheet\(\);/s);
  const kdsSrc = readSrc('../../app/src/staff/kds.ts');
  assert.match(kdsSrc, /closeFeeSheet\(\);\n\s*feed\.dispose\(\)/);
});

test('B-3: cart page syncs a deleted custom line even when the live config is empty', () => {
  const src = readSrc('../../app/src/pages/kiosk/cart.astro');
  // The both-empty early return treated "no overrides" as "nothing to sync",
  // leaving a deleted custom line (menuItemId custom_*) stale until checkout.
  assert.doesNotMatch(src, /Object\.keys\(config\.items\)\.length && !Object\.keys\(config\.customItems\)\.length/);
  assert.match(src, /if \(!cart\.items\(\)\.length\) return;/, 'an empty cart still skips the sync');
});

test('B-3: syncCartWithOverrides drops a custom_ line missing from the live config', () => {
  const synced = syncCartWithOverrides(
    [{ menuItemId: 'custom_x1', name: 'Ghost Burger', price: 150, qty: 1, variant: '' }],
    [],
    {},
    {},
  );
  assert.deepEqual(synced.removedNames, ['Ghost Burger']);
  assert.equal(synced.updated.length, 0);
});

// --- 2026-12-14 audit round (bugs / performance / reliability) ---
// Findings were verified against the code before fixing; the declined and
// owner-gated items are pinned here so a future drive-by cannot silently
// change the documented trade-offs.

test('BUG-2: KDS cancel-reason radiogroup wires the shared APG keyboard pattern', () => {
  const src = readFileSync(new URL('../../app/src/staff/kds.ts', import.meta.url), 'utf8');
  assert.match(src, /import \{ applyRadioTabindex, wireRadioGroup \} from '\.\.\/kiosk\/radio-group\.ts'/, 'kds.ts must import the shared radio-group helpers');
  assert.match(src, /wireRadioGroup\(d\.querySelector<HTMLElement>\('\.kcancel__list'\)!/, 'the cancel dialog wires arrow/Home/End navigation');
  assert.match(src, /itemSelector: '\[data-reason\]'/, 'navigation domain is the reason buttons');
  assert.match(src, /checkedIndex: \(\) => Math\.max\(0, CANCEL_REASONS\.indexOf\(reason\)\)/, 'roving tabindex follows the selected reason');
  assert.match(src, /applyRadioTabindex\(Array\.from\(d\.querySelectorAll<HTMLElement>\('\[data-reason\]'\)\), idx\)/, 'the click path refreshes the roving tabindex (R1 D1)');
});

test('PERF-2: checkout skips the order-lines rebuild when the serialized lines are unchanged', () => {
  const src = readFileSync(new URL('../../app/src/pages/kiosk/checkout.astro', import.meta.url), 'utf8');
  assert.match(src, /let lastLinesKey = '';/, 'the memo key is declared beside renderCart');
  assert.match(src, /if \(linesKey === lastLinesKey\) return;/, 'an unchanged emission skips the rebuild');
  assert.match(src, /if \(empty\) \{ lastLinesKey = ''; return; \}/, 'emptying the cart resets the memo so returning items re-render');
  // Fee-only changes must never be swallowed by the memo: the fee sheet and
  // staff sync re-render fees through renderForm()/renderStaff() directly.
  assert.match(src, /renderForm\(\);\s*\n\s*\}\);/, 'fee edits still re-render via renderForm');
});

test('PERF-1 (declined): storefront CSS stays inlined for single-RTT first paint', () => {
  const inline = readFileSync(new URL('../../app/src/storefront/inline.ts', import.meta.url), 'utf8');
  assert.match(inline, /STOREFRONT_BASE_CSS/, 'the shared inline stylesheet block still exists');
  assert.match(inline, /single-RTT|first paint|inlined/, 'the inlining intent is documented in the module header');
  const home = readFileSync(new URL('../../app/src/pages/index.astro', import.meta.url), 'utf8');
  assert.match(home, /STOREFRONT_BASE_CSS/, 'the home page still inlines the shared CSS');
});

test('BUG-3 (accepted trade-off): durable receipt clears only at the splash boundary, never on menu mount', () => {
  const splash = readFileSync(new URL('../../app/src/pages/kiosk/index.astro', import.meta.url), 'utf8');
  assert.match(splash, /save\(RECEIPT, null\)/, 'a fresh splash session still clears the durable receipt');
  const menu = readFileSync(new URL('../../app/src/pages/kiosk/menu.astro', import.meta.url), 'utf8');
  assert.doesNotMatch(menu, /save\(RECEIPT, null\)/, 'menu mount must not clear the receipt (GCash-return recovery)');
  assert.doesNotMatch(menu, /from '\.\.\/\.\.\/kiosk\/handoff'/, 'menu stays independent of the durable handoff store');
});

test('REL-4 (test-only, pinned): the non-transactional fake path stamps OPEN only when both reads fail', () => {
  const src = readFileSync(new URL('../../functions/src/payments/paymongo.ts', import.meta.url), 'utf8');
  assert.match(src, /const retried = await ref\.get\(\)\.catch\(\(\) => null\)/, 'the fake path retries the read once before stamping');
  assert.match(src, /if \(retried\?\.exists\) priorStatus = String\(retried\.data\(\)\?\.status \|\| ''\)/, 'a RESOLVED seen on retry is preserved');
  assert.match(src, /await ref\.set\(withStatus\(priorStatus\), \{ merge: true \}\)/, 'the committed row always carries a status (P-2)');
});
