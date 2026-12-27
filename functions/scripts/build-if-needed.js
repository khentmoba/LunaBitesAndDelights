// Builds functions/lib only when sources or build config are newer than the
// last successful build stamp. `npm test` and `test:derived` run after the
// workflow's TypeScript build step in CI/local CI; skipping the duplicate tsc
// keeps those steps from racing the Functions emulator over functions/lib.
const { execFileSync } = require('node:child_process');
const { existsSync, readdirSync, statSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');

/** Newest mtime under `path`, including directory mtimes so deletions/renames invalidate. */
function newestMtime(path) {
  if (!existsSync(path)) return 0;
  const st = statSync(path);
  let newest = st.mtimeMs;
  if (!st.isDirectory()) return newest;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const m = newestMtime(join(path, entry.name));
    if (m > newest) newest = m;
  }
  return newest;
}

function buildInputsMtime(rootDir = root) {
  return Math.max(
    newestMtime(join(rootDir, 'src')),
    newestMtime(join(rootDir, 'package.json')),
    newestMtime(join(rootDir, 'package-lock.json')),
    newestMtime(join(rootDir, 'tsconfig.json')),
  );
}

function needsBuild(rootDir = root) {
  const out = join(rootDir, 'lib', 'index.js');
  const stamp = join(rootDir, 'lib', '.build-stamp');
  if (!existsSync(out) || !existsSync(stamp)) return true;
  return statSync(stamp).mtimeMs < buildInputsMtime(rootDir);
}

function build(rootDir = root) {
  const tsc = join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(tsc)) {
    execFileSync('npm', ['run', 'build'], { cwd: rootDir, stdio: 'inherit', shell: process.platform === 'win32' });
    return;
  }
  execFileSync(process.execPath, [tsc], { cwd: rootDir, stdio: 'inherit' });
  // Stamp only after tsc succeeds; a failed build must not look fresh.
  require('./build-stamp.js').writeStamp(rootDir);
}

if (require.main === module) {
  if (!needsBuild()) {
    console.log('functions/lib up to date; skipping tsc');
    process.exit(0);
  }
  build();
}

module.exports = { newestMtime, buildInputsMtime, needsBuild };
