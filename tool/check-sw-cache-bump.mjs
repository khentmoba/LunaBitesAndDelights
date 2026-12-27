// Service-worker cache-bump guard (audit M4).
//
// Both workers (`app/public/kiosk/kiosk-sw.js`, `app/public/staff/sw.js`)
// serve unhashed assets cache-first/SWR and ask authors to bump the CACHE
// constant in the same PR as changes under the asset dirs. Nothing enforced
// that comment: replacing a menu photo or font at the same URL without a
// bump served stale bytes to returning tablets/phones indefinitely.
//
// This check fails when a diff touches an unhashed asset dir without also
// touching the specific worker(s) that cache that dir. Pure helper
// (`evaluateSwCacheBump`) is exported for tests; the CLI reads a changed-file
// list from $CHANGED_FILES, a git range ($BASE_SHA...$HEAD_SHA), or stdin —
// matching the other proof steps.
//
// Deletions and `.json` image sidecars are not worker-served media: deleting
// a file cannot serve stale bytes, and the `.json` sidecars are build metadata
// nothing requests (PR #207 deleted 16 of them and the old guard demanded a
// CACHE bump anyway). Worker files themselves stay guarded.
//
//   node tool/check-sw-cache-bump.mjs            # git range from env
//   node tool/check-sw-cache-bump.mjs < file     # changed files on stdin
//   CHANGED_FILES=$'a\nb' node tool/check-sw-cache-bump.mjs
//   BASE_SHA=<ref> HEAD_SHA=WORKTREE node tool/check-sw-cache-bump.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SW_FILES = ['app/public/kiosk/kiosk-sw.js', 'app/public/staff/sw.js'];
/**
 * Asset-dir -> worker(s) cache-first/SWR serving it. The mapping mirrors each
 * worker's own DISPATCH (kiosk-sw.js: photos/fonts/img; sw.js: fonts,
 * logo, /img/luna-logo- only). A dir only requires a bump in the worker that
 * actually caches it — an either-worker-passes rule let a kiosk photo swap
 * slip through on a staff-only bump, leaving kiosk devices stale.
 */
export const ASSET_DIR_WORKERS = [
  { dir: 'app/public/kiosk/fonts/', workers: ['app/public/kiosk/kiosk-sw.js', 'app/public/staff/sw.js'] },
  { dir: 'app/public/kiosk/images/luna_logo', workers: ['app/public/kiosk/kiosk-sw.js', 'app/public/staff/sw.js'] },
  { dir: 'app/public/kiosk/images/', workers: ['app/public/kiosk/kiosk-sw.js'] },
  { dir: 'app/public/img/luna-logo-', workers: ['app/public/kiosk/kiosk-sw.js', 'app/public/staff/sw.js'] },
  { dir: 'app/public/img/', workers: ['app/public/kiosk/kiosk-sw.js'] },
  { dir: 'app/public/staff/', workers: ['app/public/staff/sw.js'] },
];
export const ASSET_DIRS = ASSET_DIR_WORKERS.map(({ dir }) => dir);

/** Image metadata sidecars are not worker-served media. */
export function isSidecar(path) {
  return /\.json$/i.test(path);
}

/** True when at least one changed file is an unhashed worker-served asset. */
export function touchesSwAssets(changed) {
  return changed.some((f) => !isSidecar(f) && ASSET_DIRS.some((d) => f.startsWith(d)));
}

/** True when either worker changed in the same diff. */
export function touchesSw(changed) {
  return changed.some((f) => SW_FILES.includes(f));
}

/**
 * Workers whose CACHE must be bumped for this diff: every worker that
 * cache-first/SWR-serves a changed asset dir. Most-specific dir first, so
 * `luna_logo`/`luna-logo-` logos map to both workers while other kiosk
 * photos and /img/ assets map to the kiosk worker only.
 */
export function requiredSwBumps(changed) {
  const required = new Set();
  const active = changed.filter((f) => !isSidecar(f));
  for (const { dir, workers } of ASSET_DIR_WORKERS) {
    if (active.some((f) => f.startsWith(dir))) {
      for (const w of workers) required.add(w);
    }
  }
  return [...required];
}

/** Extracts the `const CACHE = '...'` version string from a worker source blob. */
export function swCacheVersion(source) {
  if (typeof source !== 'string') return null;
  const match = source.match(/\bconst\s+CACHE\s*=\s*(?:'([^']*)'|"([^"]*)")/);
  return match ? (match[1] ?? match[2] ?? null) : null;
}

/**
 * Guard verdict: asset changes require a same-diff *version* bump in every
 * worker that serves the changed dirs. A touch of the worker file alone is
 * not enough (a comment edit leaves `CACHE` serving stale bytes forever);
 * when base/head CACHE versions are supplied, the head version must differ
 * from the base version. Without version evidence the path check stays as
 * the fast pre-filter (unit tests, stdin lists).
 * The staff worker precaches nothing under app/public/staff today, but
 * SWR-caches same-origin GETs through its own CACHE, so that dir requires
 * the staff bump.
 * `versions` maps worker path -> { base, head } CACHE strings (either may be
 * null/missing when unavailable). `deleted` lists paths removed by the diff;
 * deletions and `.json` sidecars never require a bump.
 */
export function evaluateSwCacheBump(changed, versions = {}, { deleted = [] } = {}) {
  const deletedSet = deleted instanceof Set ? deleted : new Set(deleted);
  const active = changed.filter((f) => !deletedSet.has(f) && !isSidecar(f));
  const required = requiredSwBumps(active);
  if (required.length === 0) return { ok: true, reason: 'no worker-served asset changes' };
  const missing = required.filter((w) => {
    if (!active.includes(w)) return true;
    const v = versions[w];
    // No version evidence: fall back to the path-touch pre-filter.
    if (!v || (v.base === undefined && v.head === undefined)) return false;
    // A missing head CACHE cannot prove a bump. A missing base CACHE with a
    // head CACHE is a worker created by this PR — no stale readers exist,
    // so it passes (review-loop r1 D1). A null base with a present head
    // version string is proven new; base === null only when git show at
    // base found no CACHE (or no file).
    if (v.head === null) return true;
    if (v.base === null) return false;
    return v.head === v.base;
  });
  if (missing.length === 0) return { ok: true, reason: 'assets changed with a worker CACHE bump' };
  return {
    ok: false,
    reason:
      'Worker-served assets changed without a service-worker CACHE version bump in the ' +
      `worker(s) serving them. Change the CACHE constant in ${missing.join(' / ')} in this PR — ` +
      'otherwise returning tablets/phones keep serving the stale bytes from the old cache.',
  };
}

function gitOut(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}

/** Changed paths + deleted paths for a git range (or working tree vs base). */
function gitChangedWithStatus(base, head) {
  const range = head === 'WORKTREE' ? base : `${base}...${head}`;
  const out = gitOut(['diff', '--name-status', range]);
  const changed = [];
  const deleted = [];
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const status = parts[0];
    const path = parts[parts.length - 1];
    if (!path) continue;
    changed.push(path);
    if (status.startsWith('D')) deleted.push(path);
  }
  return { changed, deleted };
}

function changedFromEnv() {
  const base = process.env.BASE_SHA;
  const head = process.env.HEAD_SHA;
  if (base && head) {
    const fromGit = gitChangedWithStatus(base, head);
    const changed = new Set(fromGit.changed);
    const deleted = new Set(fromGit.deleted);
    if (process.env.CHANGED_FILES) {
      for (const line of process.env.CHANGED_FILES.split('\n')) {
        const p = line.trim();
        if (p) changed.add(p);
      }
    }
    if (head === 'WORKTREE') {
      for (const line of gitOut(['ls-files', '--others', '--exclude-standard']).split(/\r?\n/)) {
        const p = line.trim();
        if (p) changed.add(p);
      }
    }
    return { changed: [...changed], deleted: [...deleted] };
  }
  if (process.env.CHANGED_FILES) {
    return {
      changed: process.env.CHANGED_FILES.split('\n').map((s) => s.trim()).filter(Boolean),
      deleted: [],
    };
  }
  return null;
}

/** { worker: { base, head } } CACHE versions for the git range, when available. */
function workerCacheVersions() {
  const base = process.env.BASE_SHA;
  const head = process.env.HEAD_SHA;
  if (!base || !head) return {};
  const versions = {};
  for (const worker of SW_FILES) {
    let baseSrc = null;
    let headSrc = null;
    try {
      baseSrc = execFileSync('git', ['show', `${base}:${worker}`], { encoding: 'utf8' });
    } catch { /* worker did not exist at base (new file): treat as no base version */ }
    if (head === 'WORKTREE') {
      try {
        headSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', worker), 'utf8');
      } catch { /* worker deleted in the working tree */ }
    } else {
      try {
        headSrc = execFileSync('git', ['show', `${head}:${worker}`], { encoding: 'utf8' });
      } catch { /* worker deleted at head */ }
    }
    versions[worker] = { base: swCacheVersion(baseSrc), head: swCacheVersion(headSrc) };
  }
  return versions;
}

async function main() {
  let parsed = changedFromEnv();
  if (parsed === null) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    parsed = {
      changed: Buffer.concat(chunks).toString('utf8').split('\n').map((s) => s.trim()).filter(Boolean),
      deleted: [],
    };
  }
  const { changed, deleted } = parsed;
  if (changed.length === 0) {
    console.log('SW cache-bump check: no changed files; nothing to guard.');
    return;
  }
  const verdict = evaluateSwCacheBump(changed, workerCacheVersions(), { deleted });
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
