// Service-worker cache-bump guard (audit M4).
//
// Both workers (`app/public/kiosk/kiosk-sw.js`, `app/public/staff/sw.js`)
// serve unhashed assets cache-first/SWR and ask authors to bump the CACHE
// constant in the same PR as changes under the asset dirs. Nothing enforced
// that comment: replacing a menu photo or font at the same URL without a
// bump served stale bytes to returning tablets/phones indefinitely.
//
// This check fails when a diff touches an unhashed asset dir without also
// touching either worker. Pure helper (`evaluateSwCacheBump`) is exported
// for tests; the CLI reads a changed-file list from $CHANGED_FILES, a git
// range ($BASE_SHA...$HEAD_SHA), or stdin — matching the other proof steps.
//
//   node tool/check-sw-cache-bump.mjs            # git range from env
//   node tool/check-sw-cache-bump.mjs < file     # changed files on stdin
//   CHANGED_FILES=$'a\nb' node tool/check-sw-cache-bump.mjs

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SW_FILES = ['app/public/kiosk/kiosk-sw.js', 'app/public/staff/sw.js'];
export const ASSET_DIRS = [
  'app/public/kiosk/fonts/',
  'app/public/kiosk/images/',
  'app/public/img/',
  'app/public/staff/',
];

/** True when at least one changed file is an unhashed worker-served asset. */
export function touchesSwAssets(changed) {
  return changed.some((f) => ASSET_DIRS.some((d) => f.startsWith(d)));
}

/** True when either worker changed in the same diff. */
export function touchesSw(changed) {
  return changed.some((f) => SW_FILES.includes(f));
}

/**
 * Guard verdict: asset changes require a same-diff worker bump. The staff
 * worker precaches nothing under app/public/staff today, but SWR-caches
 * same-origin GETs, so the dir stays guarded.
 */
export function evaluateSwCacheBump(changed) {
  if (!touchesSwAssets(changed)) return { ok: true, reason: 'no worker-served asset changes' };
  if (touchesSw(changed)) return { ok: true, reason: 'assets changed with a worker bump' };
  return {
    ok: false,
    reason:
      'Worker-served assets changed without a service-worker CACHE bump. ' +
      `Bump CACHE in ${SW_FILES.join(' / ')} in this PR — otherwise returning ` +
      'tablets/phones keep serving the stale bytes from the old cache.',
  };
}

function changedFromEnv() {
  if (process.env.CHANGED_FILES) {
    return process.env.CHANGED_FILES.split('\n').map((s) => s.trim()).filter(Boolean);
  }
  const base = process.env.BASE_SHA;
  const head = process.env.HEAD_SHA;
  if (base && head) {
    return execFileSync('git', ['diff', '--name-only', `${base}...${head}`], { encoding: 'utf8' })
      .split('\n').map((s) => s.trim()).filter(Boolean);
  }
  return null;
}

async function main() {
  let changed = changedFromEnv();
  if (changed === null) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    changed = Buffer.concat(chunks).toString('utf8').split('\n').map((s) => s.trim()).filter(Boolean);
  }
  if (changed.length === 0) {
    console.log('SW cache-bump check: no changed files; nothing to guard.');
    return;
  }
  const verdict = evaluateSwCacheBump(changed);
  if (!verdict.ok) {
    console.error(`SW cache-bump check FAILED: ${verdict.reason}`);
    console.error('Changed files:\n' + changed.map((f) => `  ${f}`).join('\n'));
    process.exit(1);
  }
  console.log(`SW cache-bump check passed (${verdict.reason}).`);
}

const selfPath = join(dirname(fileURLToPath(import.meta.url)), 'check-sw-cache-bump.mjs');
if (process.argv[1] && pathToFileURL(process.argv[1]).href === pathToFileURL(selfPath).href) {
  main();
}
