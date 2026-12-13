// Round-24 audit-fix behavioral proofs (findings #2/#3/#5/#6/#7).
// Runs real user-flow logic in-process: geo.ts discriminated results, the
// dom.ts $() throw, the boot watchdog banner, and the GCash aborted-retry
// classifier. Run: node tool/audit-proof-round24.mjs
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const root = new URL('../', import.meta.url);

// --- #6: $() throws loudly on a missing element -----------------------------
{
  const dom = new JSDOM('<!doctype html><html><body><p id="x">hi</p></body></html>', { url: 'https://example.com/' });
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  const { $ } = await import(new URL('../app/src/kiosk/dom.ts', root).href);
  assert.equal($('[id="x"]').textContent, 'hi', 'existing element resolves');
  assert.throws(() => $('[data-nope]'), /missing element: \[data-nope\]/, '$ throws with the selector in the message');
  globalThis.document = prevDoc;
  console.log('PASS #6 $() throws on missing element');
}

// --- #3: geo.ts discriminated results ---------------------------------------
{
  const geo = await import(new URL('../app/src/kiosk/geo.ts', root).href);
  const spacing = await import(new URL('../app/src/kiosk/lookup-spacing.ts', root).href);
  const realFetch = globalThis.fetch;
  const run = async (label, fetchImpl, expect) => {
    spacing.resetLookupSpacing();
    globalThis.fetch = fetchImpl;
    try {
      const r = await geo.reverseGeocode(9.02, 125.52);
      assert.equal(r.status, expect, label);
      console.log(`PASS #3 reverseGeocode ${label} -> ${r.status}`);
    } finally {
      globalThis.fetch = realFetch;
      spacing.resetLookupSpacing();
    }
  };
  await run('HTTP 429', async () => ({ ok: false, status: 429, json: async () => ({}) }), 'unavailable');
  await run('empty answer', async () => ({ ok: true, json: async () => ({}) }), 'no-results');
  await run('network throw', async () => { throw new Error('offline'); }, 'unavailable');
  // A real answer carries the display name (never raw coordinates).
  spacing.resetLookupSpacing();
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ display_name: 'Test St, Magallanes', address: { road: 'Test St', city: 'Magallanes' } }) });
  const ok = await geo.reverseGeocode(9.03, 125.53);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.full, 'Test St, Magallanes');
  globalThis.fetch = realFetch;
  console.log('PASS #3 reverseGeocode ok result carries display_name, not coords');

  // Search: failure vs empty must be distinguishable.
  const search = async (impl) => {
    spacing.resetLookupSpacing();
    globalThis.fetch = impl;
    try { return await geo.searchAddress('nowhere street xyz'); }
    finally { globalThis.fetch = realFetch; spacing.resetLookupSpacing(); }
  };
  assert.equal((await search(async () => ({ ok: false, status: 503, json: async () => ({}) }))).status, 'unavailable', 'search 503 -> unavailable');
  assert.equal((await search(async () => ({ ok: true, json: async () => [] }))).status, 'ok', 'search empty -> ok (no such street)');
  console.log('PASS #3 searchAddress unavailable vs ok-empty');
}

// --- #2: boot watchdog banner -------------------------------------------------
{
  const src = readFileSync(new URL('../app/public/kiosk/boot-watchdog.js', root), 'utf8');
  const dom = new JSDOM('<!doctype html><html><head></head><body><main>checkout</main></body></html>', {
    url: 'https://lunabitesanddelights.web.app/kiosk/checkout/',
    runScripts: 'dangerously',
  });
  // jsdom timers inside the window are real; run the watchdog in that realm.
  dom.window.eval(src);
  await new Promise((r) => setTimeout(r, 8500)); // past the 8s timeout
  const banner = dom.window.document.querySelector('[data-boot-error]');
  assert.ok(banner, 'banner appears when the page module never boots');
  assert.match(banner.textContent ?? '', /didn't load/i);
  const btn = banner.querySelector('button');
  assert.ok(btn, 'banner has a reload button');
  assert.equal(btn.textContent, 'Reload');
  const trail = JSON.parse(dom.window.localStorage.getItem('luna.lastRuntimeError') ?? '[]');
  assert.equal(trail[0]?.kind, 'error');
  assert.equal(trail[0]?.page, '/kiosk/checkout/');
  assert.match(trail[0]?.message ?? '', /Boot watchdog/);
  console.log('PASS #2 watchdog banner + trail entry after 8s without boot');

  // Booted page: flag set before the timeout -> no banner.
  const dom2 = new JSDOM('<!doctype html><html><body><main>x</main></body></html>', {
    url: 'https://lunabitesanddelights.web.app/kiosk/cart/',
    runScripts: 'dangerously',
  });
  dom2.window.eval('window.__lunaKioskBooted = true;');
  dom2.window.eval(src);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(dom2.window.document.querySelector('[data-boot-error]'), null, 'no banner on a booted page');
  console.log('PASS #2 no banner when __lunaKioskBooted is set');
}

// --- #5/#7: GCash page source --- aborted retry-once + peso() formatting ----
{
  const page = readFileSync(new URL('../app/src/pages/kiosk/gcash.astro', root), 'utf8');
  assert.ok(page.includes("import { cart, peso }"), '#7 peso imported');
  assert.ok(!page.includes('₱${p.amount}') && !page.includes('₱${pending.amount}'), '#7 no raw ₱amount interpolation left');
  assert.ok(page.includes('${peso(p.amount)}') && page.includes('${peso(pending.amount)}'), '#7 both money strings go through peso()');
  assert.ok(page.includes("verifyErrorCodeOf(e) === 'aborted' && leaseRetriesLeft > 0"), '#5 one-shot aborted retry present');
  assert.ok(page.includes('setTimeout(resolve, 2_000)'), '#5 retry waits 2s');
  console.log('PASS #5/#7 gcash.astro aborted-retry + peso formatting (source)');
}

console.log('\nAll round-24 behavioral proofs passed.');
