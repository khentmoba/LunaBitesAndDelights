// Round-24 audit-fix behavioral proofs (findings #2/#3/#5/#6/#7).
// Runs real user-flow logic in-process: geo.ts discriminated results, the
// dom.ts $() throw, the boot watchdog banner, and the GCash aborted-retry
// classifier. Run: node tool/audit-proof-round24.mjs
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = pathToFileURL(repoRoot + '/').href;
const srcUrl = (rel) => pathToFileURL(join(repoRoot, rel)).href;

const openWindows = [];
const track = (dom) => {
  openWindows.push(dom.window);
  return dom;
};

/** Captures jsdom timers so the 8s watchdog timeout can be fired on demand. */
function fakeTimers(dom) {
  const timeouts = [];
  dom.window.setTimeout = (fn, ms = 0, ...args) => {
    timeouts.push({ fn, ms, args });
    return timeouts.length;
  };
  dom.window.setInterval = () => 0;
  dom.window.clearTimeout = () => {};
  dom.window.clearInterval = () => {};
  return {
    runTimeouts(minMs = 0) {
      for (const t of timeouts) if (t.ms >= minMs) t.fn(...t.args);
    },
  };
}

let exitCode = 0;
try {

// --- #6: $() throws loudly on a missing element -----------------------------
{
  const dom = track(new JSDOM('<!doctype html><html><body><p id="x">hi</p></body></html>', { url: 'https://example.com/' }));
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  const { $ } = await import(srcUrl('app/src/kiosk/dom.ts'));
  assert.equal($('[id="x"]').textContent, 'hi', 'existing element resolves');
  assert.throws(() => $('[data-nope]'), /missing element: \[data-nope\]/, '$ throws with the selector in the message');
  globalThis.document = prevDoc;
  console.log('PASS #6 $() throws on missing element');
}

// --- #3: geo.ts discriminated results ---------------------------------------
{
  const geo = await import(srcUrl('app/src/kiosk/geo.ts'));
  const spacing = await import(srcUrl('app/src/kiosk/lookup-spacing.ts'));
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
  const src = readFileSync(new URL('app/public/kiosk/boot-watchdog.js', root), 'utf8');
  const dom = track(new JSDOM('<!doctype html><html><head></head><body><main>checkout</main></body></html>', {
    url: 'https://lunabitesanddelights.web.app/kiosk/checkout/',
    runScripts: 'dangerously',
  }));
  // Fire the watchdog's 8s timeout on demand instead of sleeping 8.5s.
  const timers = fakeTimers(dom);
  dom.window.eval(src);
  timers.runTimeouts(8000);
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
  const dom2 = track(new JSDOM('<!doctype html><html><body><main>x</main></body></html>', {
    url: 'https://lunabitesanddelights.web.app/kiosk/cart/',
    runScripts: 'dangerously',
  }));
  dom2.window.eval('window.__lunaKioskBooted = true;');
  const timers2 = fakeTimers(dom2);
  dom2.window.eval(src);
  timers2.runTimeouts(8000);
  assert.equal(dom2.window.document.querySelector('[data-boot-error]'), null, 'no banner on a booted page');
  console.log('PASS #2 no banner when __lunaKioskBooted is set');

  // Page-chunk resource failure fires the banner immediately (D5): a failed
  // /_astro/ script (capture-phase error) shows it without waiting 8s, and a
  // non-_astro script error does not.
  const dom3 = track(new JSDOM('<!doctype html><html><body><main>x</main></body></html>', {
    url: 'https://lunabitesanddelights.web.app/kiosk/menu/',
    runScripts: 'dangerously',
  }));
  fakeTimers(dom3);
  dom3.window.eval(src);
  const fireScriptError = (srcAttr) => {
    // Connected element: a detached target never propagates to the window
    // capture listener. jsdom does not load external resources by default,
    // so appending is inert; dispatching `error` on the script mimics the
    // real resource-load failure the watchdog listens for.
    const s = dom3.window.document.createElement('script');
    s.setAttribute('src', srcAttr);
    dom3.window.document.body.appendChild(s);
    s.dispatchEvent(new dom3.window.Event('error', { bubbles: false, cancelable: true }));
  };
  fireScriptError('https://example.com/other.js');
  assert.equal(dom3.window.document.querySelector('[data-boot-error]'), null, 'non-_astro script error ignored');
  fireScriptError('/_astro/menu.abc123.js');
  const b3 = dom3.window.document.querySelector('[data-boot-error]');
  assert.ok(b3, 'failed /_astro chunk shows the banner immediately');
  console.log('PASS #2 _astro chunk resource error shows banner immediately (D5)');
}

// --- #5: lease-contention retry executes (behavioral, drives the real loop) --
{
  const { startCheckoutWithLeaseRetry, checkoutErrorCodeOf } = await import(
    srcUrl('app/src/kiosk/payment-host.ts')
  );
  const aborted = () => Object.assign(new Error('Checkout session is already being created. Please retry in a moment.'), { code: 'functions/aborted' });
  const quick = { delayMs: 1 };

  // First call contends (aborted), retry succeeds: exactly one retry, result returned.
  let calls = 0;
  const ok = await startCheckoutWithLeaseRetry(async () => {
    calls += 1;
    if (calls === 1) throw aborted();
    return { checkoutUrl: 'https://paymongo.com/checkout/x', checkoutSessionId: 's1' };
  }, { retriesLeft: 1, ...quick });
  assert.equal(calls, 2, '#5 first aborted retried exactly once');
  assert.equal(ok.checkoutSessionId, 's1', '#5 retry result returned');

  // Contention twice: no second retry â€” the error surfaces (manual RETRY path).
  let calls2 = 0;
  await assert.rejects(
    startCheckoutWithLeaseRetry(async () => { calls2 += 1; throw aborted(); }, { retriesLeft: 1, ...quick }),
    /already being created/,
    '#5 second aborted propagates',
  );
  assert.equal(calls2, 2, '#5 bounded: at most one retry');

  // A non-aborted error is never retried.
  let calls3 = 0;
  await assert.rejects(
    startCheckoutWithLeaseRetry(async () => { calls3 += 1; throw Object.assign(new Error('boom'), { code: 'functions/internal' }); }, { retriesLeft: 1, ...quick }),
    /boom/,
  );
  assert.equal(calls3, 1, '#5 non-aborted errors pass through immediately');

  // retriesLeft exhausted up front: no retry even on aborted.
  let calls4 = 0;
  await assert.rejects(
    startCheckoutWithLeaseRetry(async () => { calls4 += 1; throw aborted(); }, { retriesLeft: 0, ...quick }),
    /already being created/,
  );
  assert.equal(calls4, 1, '#5 retriesLeft=0 disables the retry');

  assert.equal(checkoutErrorCodeOf(aborted()), 'aborted');
  assert.equal(checkoutErrorCodeOf(new Error('x')), '');
  console.log('PASS #5 startCheckoutWithLeaseRetry drives aborted -> one retry (behavioral)');
}

// --- #7: GCash page source --- peso() formatting at both money strings -------
{
  const page = readFileSync(new URL('app/src/pages/kiosk/gcash.astro', root), 'utf8');
  assert.ok(page.includes("import { cart, peso }"), '#7 peso imported');
  assert.ok(!page.includes('â‚±${p.amount}') && !page.includes('â‚±${pending.amount}'), '#7 no raw â‚±amount interpolation left');
  assert.ok(page.includes('${peso(p.amount)}') && page.includes('${peso(pending.amount)}'), '#7 both money strings go through peso()');
  console.log('PASS #7 gcash.astro peso() formatting (source)');
}

console.log('\nAll round-24 behavioral proofs passed.');
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  for (const w of openWindows) {
    try { w.close(); } catch {}
  }
}
// jsdom windows keep timers alive (watchdog polls); exit explicitly so a
// failed assertion can never hang the process.
process.exit(exitCode);

