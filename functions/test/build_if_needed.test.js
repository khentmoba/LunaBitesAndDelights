const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { newestMtime, needsBuild } = require('../scripts/build-if-needed');

test('build-if-needed invalidates on source edits, deletions, and missing stamp', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luna-build-if-needed-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export {};\n');
    fs.writeFileSync(path.join(dir, 'package.json'), '{}\n');
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}\n');
    fs.writeFileSync(path.join(dir, 'lib', 'index.js'), '');
    fs.writeFileSync(path.join(dir, 'lib', '.build-stamp'), '');

    const base = new Date('2026-01-01T00:00:00Z');
    const stampTime = new Date('2026-01-02T00:00:00Z');
    const newer = new Date('2026-01-03T00:00:00Z');
    const set = (rel, when) => fs.utimesSync(path.join(dir, rel), when, when);
    for (const rel of ['src/index.ts', 'src', 'package.json', 'tsconfig.json']) set(rel, base);
    for (const rel of ['lib/index.js', 'lib/.build-stamp']) set(rel, stampTime);

    assert.equal(needsBuild(dir), false, 'fresh stamp skips the duplicate tsc');

    set('src/index.ts', newer);
    assert.equal(needsBuild(dir), true, 'a newer source file triggers a build');

    set('src/index.ts', base);
    set('src', newer);
    assert.equal(needsBuild(dir), true, 'a directory mtime change (deletion/rename) triggers a build');

    set('src', base);
    fs.rmSync(path.join(dir, 'lib', '.build-stamp'));
    assert.equal(needsBuild(dir), true, 'a missing build stamp triggers a build');

    fs.writeFileSync(path.join(dir, 'lib', '.build-stamp'), '');
    set('lib/.build-stamp', stampTime);
    fs.rmSync(path.join(dir, 'lib', 'index.js'));
    assert.equal(needsBuild(dir), true, 'a missing lib/index.js triggers a build');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('newestMtime includes directory mtimes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luna-newest-mtime-'));
  try {
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'x');
    const old = new Date('2026-01-01T00:00:00Z');
    const newer = new Date('2026-01-05T00:00:00Z');
    fs.utimesSync(file, old, old);
    fs.utimesSync(dir, newer, newer);
    assert.ok(newestMtime(dir) >= newer.getTime(), 'directory mtime is considered');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
