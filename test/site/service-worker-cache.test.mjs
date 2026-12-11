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

test('asset change with either worker bump passes', () => {
  assert.equal(evaluateSwCacheBump(['app/public/img/pink-wash.webp', 'app/public/kiosk/kiosk-sw.js']).ok, true);
  assert.equal(evaluateSwCacheBump(['app/public/kiosk/fonts/Caveat-600.woff2', 'app/public/staff/sw.js']).ok, true);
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
