// Service-worker cache-bump guard (audit M4): unhashed assets under the
// kiosk/staff public dirs are served cache-first/SWR, so a diff touching
// one must bump a worker CACHE constant in the same PR. Behavioral tests
// against the compiled helper, per CODING_STANDARDS.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateSwCacheBump, swCacheVersion, touchesSw, touchesSwAssets } from '../../tool/check-sw-cache-bump.mjs';

// Fixtures reference real tracked files: file-refs.test.mjs requires every
// path named in code/docs to exist.
test('asset change without a worker bump fails with the remedy', () => {
  const verdict = evaluateSwCacheBump(['app/public/kiosk/images/burger_with_egg.webp']);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /CACHE/);
});

test('asset change with the serving worker bump passes', () => {
  assert.equal(evaluateSwCacheBump(['app/public/img/pink-wash.webp', 'app/public/kiosk/kiosk-sw.js']).ok, true);
  assert.equal(
    evaluateSwCacheBump([
      'app/public/kiosk/fonts/Caveat-600.woff2',
      'app/public/kiosk/kiosk-sw.js',
      'app/public/staff/sw.js',
    ]).ok,
    true,
  );
  // Logos are the one dual-served asset: both workers cache-first/SWR them.
  assert.equal(
    evaluateSwCacheBump([
      'app/public/kiosk/images/luna_logo.webp',
      'app/public/kiosk/kiosk-sw.js',
      'app/public/staff/sw.js',
    ]).ok,
    true,
  );
  assert.equal(
    evaluateSwCacheBump(['app/public/img/luna-logo-240.avif', 'app/public/kiosk/kiosk-sw.js', 'app/public/staff/sw.js']).ok,
    true,
  );
});

test('bumping the wrong worker does not satisfy the guard', () => {
  // A kiosk photo swap with only a staff bump leaves kiosk devices serving
  // the stale cache-first bytes — the failure this guard exists to prevent.
  const photoSwap = evaluateSwCacheBump(['app/public/kiosk/images/burger_with_egg.webp', 'app/public/staff/sw.js']);
  assert.equal(photoSwap.ok, false);
  assert.match(photoSwap.reason, /kiosk-sw\.js/);
  // A font lives in both workers: either alone is not enough.
  const fontSwap = evaluateSwCacheBump(['app/public/kiosk/fonts/Caveat-600.woff2', 'app/public/staff/sw.js']);
  assert.equal(fontSwap.ok, false);
  const logoSwap = evaluateSwCacheBump(['app/public/kiosk/images/luna_logo.webp', 'app/public/kiosk/kiosk-sw.js']);
  assert.equal(logoSwap.ok, false);
  assert.match(logoSwap.reason, /staff\/sw\.js/);
});

test('code-only diffs are not guarded', () => {
  assert.equal(evaluateSwCacheBump(['app/src/kiosk/menu-overrides.ts', 'functions/src/util/security.ts']).ok, true);
  assert.equal(evaluateSwCacheBump([]).ok, true);
});

test('deleted files and .json image sidecars do not demand a CACHE bump', () => {
  // Built from parts so file-refs.test.mjs does not treat the deleted
  // sidecar path as a live repo reference.
  const sidecar = ['app', 'public', 'img', 'favicon-32.png.json'].join('/');
  const asset = ['app', 'public', 'img', 'favicon-32.png'].join('/');
  assert.equal(evaluateSwCacheBump([sidecar]).ok, true, 'sidecar metadata is not worker-served media');
  assert.equal(evaluateSwCacheBump([asset], {}, { deleted: [asset] }).ok, true, 'a deleted asset cannot serve stale bytes');
  assert.equal(evaluateSwCacheBump([asset]).ok, false, 'a live asset edit still needs a bump');
  assert.equal(
    evaluateSwCacheBump([sidecar, 'app/public/staff/sw.js'], {
      'app/public/staff/sw.js': { base: 'luna-staff-v9', head: 'luna-staff-v9' },
    }).ok,
    false,
    'a worker edit without a CACHE version change still fails',
  );
});

test('staff public dir is guarded (SWR same-origin GETs)', () => {
  assert.equal(touchesSwAssets(['app/public/staff/manifest.webmanifest']), true);
  assert.equal(touchesSw(['app/public/staff/sw.js']), true);
  assert.equal(evaluateSwCacheBump(['app/public/staff/manifest.webmanifest']).ok, false);
});

test('M5: workers prune via in-memory counters and skip enumeration under the cap', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const kiosk = readFileSync(join(root, 'app/public/kiosk/kiosk-sw.js'), 'utf8');
  const staff = readFileSync(join(root, 'app/public/staff/sw.js'), 'utf8');
  for (const [name, src] of [['kiosk-sw.js', kiosk], ['sw.js (staff)', staff]]) {
    assert.match(src, /let (?:navCount|astroCount) = null;/, `${name} keeps an approximate entry count`);
    assert.match(src, /await seedCounts\(cache\);/, `${name} seeds counts once before pruning`);
    assert.match(src, /if \((?:navCount|astroCount) !== null && (?:navCount|astroCount) <= MAX_/, `${name} skips enumeration while under the cap`);
    assert.match(src, /cache\.match\(req, \{ ignoreSearch: true \}\)/, `${name} checks existence before incrementing`);
  }
});

test('M5: workers increment only the counter for the class being written', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const kiosk = readFileSync(join(root, 'app/public/kiosk/kiosk-sw.js'), 'utf8');
  const staff = readFileSync(join(root, 'app/public/staff/sw.js'), 'utf8');
  // Kiosk: nav vs asset is selected by isNav; incrementing both on every new
  // entry inflated both counters and disabled the prune fast-paths for the
  // worker's whole life (counts only seed when null).
  assert.match(kiosk, /if \(isNav\) \{\s*if \(navCount !== null\) navCount\+\+;/, 'kiosk increments only navCount for navigations');
  assert.match(kiosk, /else if \(assetCount !== null\) \{\s*assetCount\+\+;/, 'kiosk increments only assetCount for assets');
  // Staff: astro vs nav vs font asset are selected by branch; all three must
  // not increment together.
  assert.match(staff, /if \(pathname\.startsWith\('\/_astro\/'\)\) \{\s*if \(astroCount !== null\) astroCount\+\+;/, 'staff increments only astroCount for bundles');
  assert.match(staff, /else if \(req\.mode === 'navigate'\) \{\s*if \(navCount !== null\) navCount\+\+;/, 'staff increments only navCount for navigations');
  assert.match(staff, /else if \(isFontAssetPath\(pathname\)\) \{\s*if \(assetCount !== null\) assetCount\+\+;/, 'staff increments only assetCount for fonts/logos');
});

test('swCacheVersion extracts the CACHE constant from a worker source blob', () => {
  assert.equal(swCacheVersion("const CACHE = 'luna-kiosk-v6';"), 'luna-kiosk-v6');
  assert.equal(swCacheVersion('const CACHE = "luna-staff-v8";'), 'luna-staff-v8');
  assert.equal(swCacheVersion('// no cache here\n'), null);
  assert.equal(swCacheVersion(null), null);
  assert.equal(swCacheVersion(undefined), null);
});

test('a worker-file touch without a CACHE version change does not satisfy the guard', () => {
  // The exact failure the guard exists to prevent (audit A9, 2026-12-13):
  // editing a comment in kiosk-sw.js leaves `CACHE = 'luna-kiosk-v5'`
  // serving stale fonts/images SWR forever.
  const unchanged = evaluateSwCacheBump(
    ['app/public/kiosk/images/burger_with_egg.webp', 'app/public/kiosk/kiosk-sw.js'],
    { 'app/public/kiosk/kiosk-sw.js': { base: 'luna-kiosk-v5', head: 'luna-kiosk-v5' } },
  );
  assert.equal(unchanged.ok, false);
  assert.match(unchanged.reason, /CACHE/);
  assert.match(unchanged.reason, /kiosk-sw\.js/);

  const bumped = evaluateSwCacheBump(
    ['app/public/kiosk/images/burger_with_egg.webp', 'app/public/kiosk/kiosk-sw.js'],
    { 'app/public/kiosk/kiosk-sw.js': { base: 'luna-kiosk-v5', head: 'luna-kiosk-v6' } },
  );
  assert.equal(bumped.ok, true);

  // A missing head CACHE cannot prove a bump.
  const missing = evaluateSwCacheBump(
    ['app/public/kiosk/images/burger_with_egg.webp', 'app/public/kiosk/kiosk-sw.js'],
    { 'app/public/kiosk/kiosk-sw.js': { base: 'luna-kiosk-v5', head: null } },
  );
  assert.equal(missing.ok, false);
  // A worker created by this PR (no base CACHE) with a head CACHE passes:
  // a brand-new cache has no stale readers (review-loop r1 D1).
  const created = evaluateSwCacheBump(
    ['app/public/kiosk/images/burger_with_egg.webp', 'app/public/kiosk/kiosk-sw.js'],
    { 'app/public/kiosk/kiosk-sw.js': { base: null, head: 'luna-kiosk-v1' } },
  );
  assert.equal(created.ok, true);
});
