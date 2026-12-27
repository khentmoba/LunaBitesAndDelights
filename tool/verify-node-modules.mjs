// Verifies cached node_modules trees before CI skips `npm ci`, and records
// lockfile/Node/platform/arch markers after a fresh install so a restored
// cache can be proven to match the current checkout.
//
//   node tool/verify-node-modules.mjs verify functions
//   node tool/verify-node-modules.mjs verify . app functions
//   node tool/verify-node-modules.mjs record functions
//
// `verify` always exits 0 for a missing/invalid tree (so the workflow can
// fall back to `npm ci`) and writes `valid=true|false` to $GITHUB_OUTPUT when
// set. `record` writes the marker into each installed node_modules and exits
// non-zero if the install is missing.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MARKER_FILE = '.luna-cache-marker.json';
export const MARKER_SCHEMA = 1;

/** Packages that must exist for each dependency tree this repo installs. */
export const REQUIRED_PACKAGES = {
  '.': ['yaml', 'jsdom', 'pngjs', 'firebase-tools'],
  app: ['astro', '@astrojs/check', 'typescript', 'eslint'],
  functions: [
    'firebase-admin',
    'firebase-functions',
    'typescript',
    'eslint',
    '@firebase/rules-unit-testing',
    'firebase',
  ],
};

export function lockfileHash(dir, root = process.cwd()) {
  const lock = join(root, dir, 'package-lock.json');
  if (!existsSync(lock)) return null;
  return createHash('sha256').update(readFileSync(lock)).digest('hex');
}

export function expectedMarker(
  dir,
  {
    root = process.cwd(),
    nodeVersion = process.version,
    platform = process.platform,
    arch = process.arch,
  } = {},
) {
  const hash = lockfileHash(dir, root);
  if (!hash) return null;
  return { schema: MARKER_SCHEMA, lockHash: hash, nodeVersion, platform, arch };
}

export function verifyNodeModules(dir, opts = {}) {
  const root = opts.root ?? process.cwd();
  if (!Object.prototype.hasOwnProperty.call(REQUIRED_PACKAGES, dir)) {
    return { ok: false, reason: `unknown dependency dir "${dir}"` };
  }
  const nm = join(root, dir, 'node_modules');
  const expected = expectedMarker(dir, { ...opts, root });
  if (!expected) return { ok: false, reason: `missing ${dir}/package-lock.json` };
  if (!existsSync(join(nm, '.package-lock.json'))) {
    return { ok: false, reason: `missing ${dir}/node_modules/.package-lock.json` };
  }
  const markerPath = join(nm, MARKER_FILE);
  if (!existsSync(markerPath)) {
    return { ok: false, reason: `missing ${dir}/node_modules/${MARKER_FILE}` };
  }
  let actual;
  try {
    actual = JSON.parse(readFileSync(markerPath, 'utf8'));
  } catch {
    return { ok: false, reason: `invalid marker JSON in ${dir}/node_modules/${MARKER_FILE}` };
  }
  for (const key of ['schema', 'lockHash', 'nodeVersion', 'platform', 'arch']) {
    if (actual?.[key] !== expected[key]) {
      return { ok: false, reason: `${dir} cache marker ${key} mismatch` };
    }
  }
  for (const pkg of REQUIRED_PACKAGES[dir]) {
    if (!existsSync(join(nm, ...pkg.split('/')))) {
      return { ok: false, reason: `missing ${dir}/node_modules/${pkg}` };
    }
  }
  return { ok: true, reason: 'ok' };
}

export function recordNodeModules(dir, opts = {}) {
  const root = opts.root ?? process.cwd();
  if (!Object.prototype.hasOwnProperty.call(REQUIRED_PACKAGES, dir)) {
    throw new Error(`unknown dependency dir "${dir}"`);
  }
  const nm = join(root, dir, 'node_modules');
  const expected = expectedMarker(dir, { ...opts, root });
  if (!expected) throw new Error(`missing ${dir}/package-lock.json`);
  if (!existsSync(nm)) throw new Error(`missing ${dir}/node_modules; run npm ci first`);
  writeFileSync(join(nm, MARKER_FILE), `${JSON.stringify(expected)}\n`, 'utf8');
  return expected;
}

export function verifyAll(dirs, opts = {}) {
  const results = dirs.map((dir) => ({ dir, ...verifyNodeModules(dir, opts) }));
  return { ok: results.every((r) => r.ok), results };
}

export function recordAll(dirs, opts = {}) {
  return dirs.map((dir) => ({ dir, marker: recordNodeModules(dir, opts) }));
}

function parseArgs(argv) {
  const [action, ...dirs] = argv;
  if (!['verify', 'record'].includes(action) || dirs.length === 0) {
    throw new Error('usage: node tool/verify-node-modules.mjs <verify|record> <dir>...');
  }
  return { action, dirs };
}

function main() {
  const { action, dirs } = parseArgs(process.argv.slice(2));
  if (action === 'verify') {
    const { ok, results } = verifyAll(dirs);
    for (const r of results) {
      console.log(`${r.ok ? 'OK' : 'MISS'}  ${r.dir}: ${r.reason}`);
    }
    if (process.env.GITHUB_OUTPUT) {
      writeFileSync(process.env.GITHUB_OUTPUT, `valid=${ok}\n`, { flag: 'a' });
    }
    return;
  }
  for (const { dir, marker } of recordAll(dirs)) {
    console.log(`RECORDED  ${dir}: ${marker.lockHash.slice(0, 12)} node ${marker.nodeVersion} ${marker.platform}/${marker.arch}`);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main();
  } catch (err) {
    console.error(String(err?.message || err));
    process.exit(1);
  }
}
