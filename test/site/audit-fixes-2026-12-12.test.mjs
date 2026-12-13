import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Regression guards for the 2026-12-12 scheduled audit (bugs / performance /
// reliability). The kiosk/GCash flows are Astro islands driven end-to-end by
// the emulator E2E, so these pin the structural seams the fixes rely on, in
// the same style as audit-fixes-2026-12-11.test.mjs.
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('P1-1: payment success/cancel pages offer a guarded receipt return path', () => {
  const success = read('../../app/src/pages/payment/success/index.astro');
  const cancel = read('../../app/src/pages/payment/cancel/index.astro');
  for (const [name, src] of [['success', success], ['cancel', cancel]]) {
    assert.match(src, /showResume=\{\{ href: '\/kiosk\/gcash\/'/, `${name} page declares the resume link`);
    assert.match(src, /validPending\(load\(PENDING\)\)/, `${name} page reveals the link only with a valid durable handoff`);
    assert.match(src, /querySelector<HTMLAnchorElement>\('\[data-resume\]'\)/, `${name} page unhides its resume link`);
    assert.doesNotMatch(src, /callFn\(/, `${name} page must not call callables itself`);
  }

  const layout = read('../../app/src/layouts/NoticeCard.astro');
  assert.match(layout, /showResume\?: \{ href: string; label: string \}/, 'NoticeCard accepts an optional guarded link');
  assert.match(layout, /hidden data-resume/, 'the resume link renders hidden until the page script confirms a handoff');
  assert.match(layout, /\[data-resume\]\[hidden\]\{display:none\}/, '.btn display:flex would defeat the hidden attribute without an explicit rule');
  // The 404 page shares the layout and must stay a plain notice.
  const notFound = read('../../app/src/pages/404.astro');
  assert.doesNotMatch(notFound, /showResume/, '404 page does not opt into the resume link');
});

test('P3-3: splash blanks an abandoned checkout draft alongside the receipt', () => {
  const splash = read('../../app/src/pages/kiosk/index.astro');
  assert.match(splash, /import \{ DRAFT, PENDING, RECEIPT, blankDraftForNextShopper, load, save \}/, 'splash imports the blanking helper and PENDING');
  assert.match(
    splash,
    /if \(!\(document as Document & \{ prerendering\?: boolean \}\)\.prerendering\) \{\s*\n\s*save\(RECEIPT, null\);\s*\n\s*save\(PENDING, null\);\s*\n\s*const blanked = blankDraftForNextShopper\(load\(DRAFT\)\);\s*\n\s*if \(blanked\) save\(DRAFT, blanked\);\s*\n\}/,
    'a fresh splash session clears RECEIPT and PENDING, and blanks DRAFT, under the same prerender guard',
  );
  assert.match(splash, /PENDING is cleared at this same\s*\/\/ boundary \(M3\)/, 'the GCash handoff is cleared at the new-customer boundary instead of surviving to the next shopper (M3)');
  assert.doesNotMatch(splash, /save\(DRAFT, null\)/, 'the splash must not wipe the draft: submitted-state anchors would be lost (review D1)');
});

test('P3-3/D1: blankDraftForNextShopper blanks PII but keeps dedupe anchors', async () => {
  const { blankDraftForNextShopper } = await import('../../app/src/kiosk/handoff.ts');
  const stored = {
    name: 'Ana Reyes', phone: '09171234567', address: 'Purok 5',
    orderType: 'Delivery', paymentMethod: 'Cash',
    lat: 9.02, lng: 125.51, pinned: true, distance: 1.5,
    pendingDocId: 'ord123', pendingNumber: 'LU-1',
    pendingCart: 'a'.repeat(16), idempotencyKey: 'AbC_123-'.repeat(4),
    fees: [{ label: 'Delivery fee', amount: 20 }],
  };
  const blanked = blankDraftForNextShopper(stored);
  assert.ok(blanked, 'a stored draft blanks to a draft');
  assert.equal(blanked.name, '', 'PII name is blanked');
  assert.equal(blanked.phone, '', 'PII phone is blanked');
  assert.equal(blanked.address, '', 'PII address is blanked');
  assert.equal(blanked.pinned, false, 'location pin is reset');
  assert.equal(blanked.distance, 0, 'distance is reset');
  assert.equal(blanked.orderType, 'Pickup', 'order type resets to the fresh default');
  assert.deepEqual(blanked.fees, [{ label: 'Delivery fee', amount: 20 }], 'staff fees survive: half of the dedupe fingerprint, and never shown to shoppers (review D4)');
  assert.equal(blanked.pendingDocId, 'ord123', 'GCash anchor survives for retry dedupe');
  assert.equal(blanked.pendingNumber, 'LU-1', 'display number anchor survives');
  assert.equal(blanked.pendingCart, 'a'.repeat(16), 'cart fingerprint anchor survives');
  assert.equal(blanked.idempotencyKey, 'AbC_123-'.repeat(4), 'lost-ack retry key survives (review D1)');
  assert.equal(blankDraftForNextShopper(null), null, 'no stored draft stays absent');
});

test('P3-1: staff service worker prunes cached fonts/logos and bumps its cache', () => {
  const sw = read('../../app/public/staff/sw.js');
  assert.match(sw, /const CACHE = 'luna-staff-v8';/, 'staff cache bumped so returning tablets pick up the prune');
  assert.match(sw, /const MAX_ASSET_ENTRIES = 40;/, 'font/logo cache is age-bounded');
  assert.match(sw, /function isFontAssetPath\(pathname\)/, 'font/logo path predicate is shared');
  assert.match(sw, /\} else if \(isFontAssetPath\(pathname\)\) \{/, 'cacheAndPrune prunes the font/logo branch, not only _astro/navigations');
  assert.match(sw, /const fontAsset = isFontAssetPath\(url\.pathname\);/, 'fetch handler reuses the predicate');
});

test('P3-2: App Check activation failure persists to the runtime-error trail', () => {
  const firebase = read('../../app/src/kiosk/firebase.ts');
  assert.match(firebase, /recordRuntimeError\(\{/, 'firebase.ts records App Check failures instead of console-only');
  assert.match(firebase, /AppCheck activation failed: \$\{errorMessageOf\(e\)\}/, 'the trail entry names the failure and stays PII-free');
  assert.match(firebase, /console\.warn\('AppCheck activation failed', e\);/, 'console context is kept for on-device debugging');

  const trail = read('../../app/src/kiosk/runtime-errors.ts');
  assert.match(trail, /export function recordRuntimeError\(entry: StoredRuntimeError\): void/, 'the trail write path is exported for diagnostics callers');
  assert.match(trail, /export function errorMessageOf\(reason: unknown\): string/, 'the error formatter is exported for diagnostics callers');
});

test('menu sheet showModal is guarded against an already-open modal (hardening)', () => {
  const menu = read('../../app/src/pages/kiosk/menu.astro');
  assert.match(
    menu,
    /try \{\s*\n\s*sheet\.showModal\(\);\s*\n\s*\} catch \{\s*\n\s*return Promise\.resolve\(\);\s*\n\s*\}/,
    'openSheet mirrors fee-sheet.ts and resolves silently if showModal throws',
  );
});

test('P1-2: production-config gate is strict and the smoke list has no duplicates', () => {
  const workflow = read('../../.github/workflows/firebase-hosting-merge.yml');
  assert.doesNotMatch(workflow, /continue-on-error: true/, 'the prod-config gate can now fail the deploy');
  assert.match(workflow, /Strict gate \(P1-2\)/, 'the strict rationale is documented at the gate');
  const probes = [...workflow.matchAll(/^ {10}smoke (\S+) /gm)].map((m) => m[1]);
  assert.equal(new Set(probes).size, probes.length, `duplicate smoke probes: ${probes.filter((p, i) => probes.indexOf(p) !== i).join(', ')}`);
});
