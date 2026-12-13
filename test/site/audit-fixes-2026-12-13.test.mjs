// Audit 2026-12-13 round (F7/F11/F12 + review D6 leftovers): regression
// coverage for the staff service-worker offline shell fallback, the
// conservative storefront speculation rules, and menu-manager button
// focus restore. Behavioral/source-invariant tests per CODING_STANDARDS.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

test('F11: staff SW falls back to the cached /staff/ shell when a deep page is evicted', () => {
  const sw = read('app/public/staff/sw.js');
  // After exact + ignoreSearch misses, the navigation catch must try the
  // cached /staff/ document (and /staff/index.html) before Response.error()
  // — an offline cold launch at /staff/kds/ boots the gate+router shell
  // instead of a browser error page.
  const fallbackIdx = sw.indexOf("matchCache('/staff/')");
  const errorIdx = sw.indexOf('Response.error()');
  assert.ok(fallbackIdx > -1, 'staff SW must fall back to cached /staff/');
  assert.ok(sw.includes("matchCache('/staff/index.html')"), 'staff SW must also try /staff/index.html');
  assert.ok(errorIdx > fallbackIdx, 'shell fallback must resolve before Response.error()');
  // The kiosk worker (separate file) is untouched by this change.
  assert.match(read('app/public/kiosk/kiosk-sw.js'), /OFFLINE_FALLBACKS/, 'kiosk SW offline fallbacks unchanged');
});

test('F12: storefront speculation prerenders use conservative eagerness (no fetch work on hover)', () => {
  for (const page of ['app/src/pages/index.astro', 'app/src/pages/menu/index.astro']) {
    const src = read(page);
    assert.match(src, /"eagerness":"conservative"/, `${page} speculation must be conservative`);
    assert.doesNotMatch(src, /"eagerness":"moderate"/, `${page} must not prerender on moderate intent (metered-data cost)`);
  }
});

test('F7: menu-manager snapshots button focus (save/reset/toggle) and restores it after render', () => {
  const src = read('app/src/staff/menu-manager.ts');
  // Snapshot: buttons are recognized alongside the price input.
  assert.match(src, /\[data-save-price\],\[data-reset-price\],\[data-toggle-stock\]/, 'focus snapshot covers the mutation buttons');
  // Restore: the refocused element is found by dataset (never raw selector
  // interpolation — review D5) and .focus()ed when not disabled.
  assert.match(src, /el\.dataset\.toggleStock === focusItemId/, 'toggle restore uses dataset comparison, not selector interpolation');
  assert.match(src, /if \(btn && !btn\.disabled\) btn\.focus\(\)/, 'restored button is focused only when enabled');
  // The price-input caret path is unchanged and mutually exclusive.
  assert.match(src, /if \(!focusButton && input && !input\.disabled\)/, 'input caret restore stays exclusive with button restore');
});
