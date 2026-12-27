// Real failure: PR #217 — a worktree with a broken app/node_modules (marker
// present, astro package directory present, but the .bin/astro shim missing)
// was treated as "deps current", so ci-local skipped npm ci and the next step
// died with `astro: not recognized`.
import { utimesSync } from 'node:fs';

export default {
  id: 'fresh-worktree-deps',
  title: 'Partial app install is not treated as current dependencies',
  kind: 'tool',
  source: 'PR #217 (broken app/node_modules: astro not recognized); 2026-11-23 retro item 5',
  description:
    'isDepsCurrent must verify the binaries the scripts invoke, not only the package directories.',
  sandbox: { linkAppModules: false },
  async setup(ctx) {
    // A fresh checkout gives lockfiles a newer mtime than the linked
    // node_modules markers; age them so only the missing binaries decide.
    const past = new Date(0);
    utimesSync(ctx.path('package-lock.json'), past, past);
    utimesSync(ctx.path('app/package-lock.json'), past, past);
    ctx.write('app/node_modules/astro/package.json', '{"name":"astro","version":"0.0.0"}\n');
    ctx.write('app/node_modules/eslint/package.json', '{"name":"eslint","version":"0.0.0"}\n');
    ctx.write('app/node_modules/.package-lock.json', '{"lockfileVersion":3}\n');
    const future = new Date(Date.now() + 60_000);
    utimesSync(ctx.path('app/node_modules/.package-lock.json'), future, future);
  },
  checks: [
    {
      id: 'partial-install-not-current',
      description: 'missing .bin/astro makes isDepsCurrent("app") false',
      async run(ctx) {
        const res = ctx.node([
          '-e',
          "import('./tool/ci-local.mjs').then(m=>console.log(String(m.isDepsCurrent('app'))))",
        ]);
        return { pass: res.stdout.trim() === 'false', detail: `got ${res.stdout.trim()}` };
      },
    },
    {
      id: 'complete-install-current',
      description: 'with .bin/astro and .bin/eslint present, isDepsCurrent("app") is true',
      async run(ctx) {
        ctx.write('app/node_modules/.bin/astro', '#!/bin/sh\n');
        ctx.write('app/node_modules/.bin/eslint', '#!/bin/sh\n');
        const res = ctx.node([
          '-e',
          "import('./tool/ci-local.mjs').then(m=>console.log(String(m.isDepsCurrent('app'))))",
        ]);
        return { pass: res.stdout.trim() === 'true', detail: `got ${res.stdout.trim()}` };
      },
    },
    {
      id: 'root-deps-current',
      description: 'root node_modules with yaml + jsdom is current',
      async run(ctx) {
        const res = ctx.node([
          '-e',
          "import('./tool/ci-local.mjs').then(m=>console.log(String(m.isDepsCurrent('.'))))",
        ]);
        return { pass: res.stdout.trim() === 'true', detail: `got ${res.stdout.trim()}` };
      },
    },
  ],
};
