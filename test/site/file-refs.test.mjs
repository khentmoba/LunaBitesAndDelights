// Every repo path named in a live doc or code comment must exist, so a moved or
// deleted file cannot leave a pointer that sends the next agent nowhere.
// History is exempt: specs/, review and critique packets, evidence write-ups,
// and paths into the deleted Flutter tree (*.dart). evals/agent is a snapshot
// of external skills whose relative paths resolve inside each skill folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const HISTORY = /^(specs|\.specify|\.agent|docs\/evidence|\.impeccable\/(review|critique|mocks)|evals\/agent)\//;
const CODE = /^(app\/src|functions\/(src|scripts|test)|tool|test|\.github)\/.*\.(ts|mjs|js|cjs|astro|ya?ml)$/;
const BUILD_OUTPUT = /^(functions\/lib|build|app\/dist)\//;
const PATH = /(?<![\w/.@-])((?:app|functions|tool|test|docs|scripts|specs|legacy-redirect|\.github|\.impeccable)\/[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z0-9]+)/g;

const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter((f) => f && !HISTORY.test(f) && (f.endsWith('.md') || CODE.test(f)));

// A path may be written from the repo root, the file's own folder, or its package (app/, functions/).
function exists(path, from) {
  const pkg = /^(app|functions)\//.exec(from)?.[1];
  return [root, join(root, dirname(from)), pkg && join(root, pkg)].some((base) => base && existsSync(join(base, path)));
}

test('paths named in docs and comments exist', () => {
  const missing = [];
  for (const f of files) {
    readFileSync(join(root, f), 'utf8').split('\n').forEach((line, i) => {
      for (const m of line.matchAll(PATH)) {
        const p = m[1].replace(/\.+$/, '');
        if (p.endsWith('.dart') || BUILD_OUTPUT.test(p) || exists(p, f)) continue;
        missing.push(`${f}:${i + 1} -> ${p}`);
      }
    });
  }
  assert.ok(files.length > 50, `scanned only ${files.length} files`);
  assert.deepEqual(missing, [], `dangling path references:\n${missing.join('\n')}`);
});

test('npm script names referenced in docs and code exist in package.json', () => {
  const scriptsByPkg = {
    root: new Set(Object.keys(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts ?? {})),
    app: new Set(Object.keys(JSON.parse(readFileSync(join(root, 'app', 'package.json'), 'utf8')).scripts ?? {})),
    functions: new Set(Object.keys(JSON.parse(readFileSync(join(root, 'functions', 'package.json'), 'utf8')).scripts ?? {})),
  };
  const allScripts = new Set([...scriptsByPkg.root, ...scriptsByPkg.app, ...scriptsByPkg.functions]);
  const PREFIX_BEFORE = /\bnpm\s+--prefix\s+(app|functions)\s+run\s+([A-Za-z0-9:_-]+)(?![A-Za-z0-9:_-])/g;
  const PREFIX_AFTER = /\bnpm\s+run\s+([A-Za-z0-9:_-]+)(?![A-Za-z0-9:_-])\s+--prefix\s+(app|functions)\b/g;
  const BARE_RUN = /\bnpm\s+run\s+([A-Za-z0-9:_-]+)(?![A-Za-z0-9:_-])(?!\s+--prefix\b)/g;

  const missing = [];
  for (const f of files) {
    const lines = readFileSync(join(root, f), 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const m of line.matchAll(PREFIX_BEFORE)) {
        const [, pkg, script] = m;
        if (!scriptsByPkg[pkg].has(script)) missing.push(`${f}:${i + 1} -> npm --prefix ${pkg} run ${script}`);
      }
      for (const m of line.matchAll(PREFIX_AFTER)) {
        const [, script, pkg] = m;
        if (!scriptsByPkg[pkg].has(script)) missing.push(`${f}:${i + 1} -> npm run ${script} --prefix ${pkg}`);
      }
      for (const m of line.matchAll(BARE_RUN)) {
        const [, script] = m;
        if (!allScripts.has(script)) missing.push(`${f}:${i + 1} -> npm run ${script}`);
      }
    });
  }

  assert.deepEqual(missing, [], `dangling npm script references:\n${missing.join('\n')}`);
});

// Every shipped menu image base name must be referenced somewhere live
// (the .avif twins are derived from the .webp names at runtime in
// app/src/kiosk/dom.ts, so the check is by base name, not full filename).
test('every kiosk menu image is referenced', () => {
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
  const corpus = [
    ...walk(join(root, 'app/src')),
    join(root, 'PRODUCT.md'),
    join(root, 'DESIGN.md'),
  ].map((f) => readFileSync(f, 'utf8')).join('\n');
  const imagesDir = join(root, 'app/public/kiosk/images');
  const bases = [...new Set(readdirSync(imagesDir).map((n) => n.replace(/\.(webp|avif|jpg|jpeg|png)$/i, '')))];
  const unreferenced = bases.filter((b) => !corpus.includes(b));
  assert.ok(bases.length > 50, `scanned only ${bases.length} image bases`);
  assert.deepEqual(unreferenced, [], `unreferenced menu images shipped:\n${unreferenced.join('\n')}`);
});
