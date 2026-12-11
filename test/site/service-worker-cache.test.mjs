// Service-worker cache-bump guard (audit M4): unhashed assets under the
// kiosk/staff public dirs are served cache-first/SWR, so a diff touching
// one must bump a worker CACHE constant in the same PR. Behavioral tests
// against the compiled helper, per CODING_STANDARDS.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSwCacheBump, touchesSw, touchesSwAssets } from '../../tool/check-sw-cache-bump.mjs';

// Fixtures reference real tracked files: file-refs.test.mjs requires every
// path named in code/docs to exist.
test('asset change without a worker bump fails with the remedy', () => {
  const verdict = evaluateSwCacheBump(['app/public/kiosk/images/burger_with_egg.webp']);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /CACHE bump/);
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

test('staff public dir is guarded (SWR same-origin GETs)', () => {
  assert.equal(touchesSwAssets(['app/public/staff/manifest.webmanifest']), true);
  assert.equal(touchesSw(['app/public/staff/sw.js']), true);
  assert.equal(evaluateSwCacheBump(['app/public/staff/manifest.webmanifest']).ok, false);
});
