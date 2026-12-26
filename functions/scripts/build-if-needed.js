// Builds functions/lib only when sources or build config are newer than
// lib/index.js. `npm test` and `test:derived` run after the workflow's
// TypeScript build step in CI/local CI; skipping the duplicate tsc keeps
// those steps from racing the Functions emulator over functions/lib.
const { execFileSync } = require('node:child_process');
const { existsSync, readdirSync, statSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');

function newestMtime(path) {
  if (!existsSync(path)) return 0;
  const st = statSync(path);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const m = newestMtime(join(path, entry.name));
    if (m > newest) newest = m;
  }
  return newest;
}

const out = join(root, 'lib', 'index.js');
const newestInput = Math.max(
  newestMtime(join(root, 'src')),
  newestMtime(join(root, 'package.json')),
  newestMtime(join(root, 'tsconfig.json')),
);
if (existsSync(out) && statSync(out).mtimeMs >= newestInput) {
  console.log('functions/lib up to date; skipping tsc');
  process.exit(0);
}

const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
if (!existsSync(tsc)) {
  execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  process.exit(0);
}
execFileSync(process.execPath, [tsc], { cwd: root, stdio: 'inherit' });
