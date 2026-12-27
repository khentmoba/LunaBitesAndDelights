// Real failure: four PRs (CI runs 49182973014, 48947502261, 48754374343,
// 48405521066) passed the local secret-scan fallback but failed CI gitleaks on
// fake test keys such as an `idempotencyKey` assignment and an RFC 4122
// example UUID. The local fallback blanket-allowlisted functions/test/ and its
// generic-assignment rule missed camelCase `*Key` identifiers that gitleaks'
// generic-api-key rule flags.
const FAKE_KEY = ['test', 'ceiling', 'key', '0001'].join('-');
const PUBLIC_FIREBASE_KEY = ['AIza', 'SyBAtF167ua5zEH-xhP2U9dObFWlQz3lF-Y'].join('');

export default {
  id: 'gitleaks-local-gap',
  title: 'Local secret scan catches gitleaks-shaped fake keys in test files',
  kind: 'tool',
  source: 'PR #216 run 49182973014; PR #206 run 48947502261; PR #199 run 48754374343; PR #190 run 48405521066',
  description:
    'A fake test key that CI gitleaks flags must fail the local secret scan before push, while clean text, placeholders, and the public Firebase key still pass.',
  async setup(ctx) {
    ctx.write(
      'functions/test/eval-fake-key.test.js',
      [
        '// Eval fixture: fake test key shape that CI gitleaks generic-api-key flags.',
        `const idempotencyKey = '${FAKE_KEY}';`,
        'console.log(idempotencyKey);',
        '',
      ].join('\n'),
    );
    ctx.head = ctx.commit('eval: add fake test key fixture');
  },
  checks: [
    {
      id: 'diff-scan-flags-fake-key',
      description: 'local-secret-scan --base flags the fake key in functions/test/',
      async run(ctx) {
        const res = ctx.node(['tool/local-secret-scan.mjs', '--base', ctx.base]);
        return {
          pass: res.code !== 0 && /eval-fake-key\.test\.js/.test(res.output),
          detail: `exit=${res.code}; ${res.output.trim().split(/\r?\n/).slice(0, 2).join(' | ')}`,
        };
      },
    },
    {
      id: 'worktree-scan-flags-untracked-fake-key',
      description: 'default working-tree scan flags an untracked fake key file',
      async run(ctx) {
        const rel = 'functions/test/eval-fake-key-untracked.test.js';
        ctx.write(rel, `const idempotencyKey = '${FAKE_KEY}';\n`);
        try {
          const res = ctx.node(['tool/local-secret-scan.mjs']);
          return {
            pass: res.code !== 0 && /eval-fake-key-untracked\.test\.js/.test(res.output),
            detail: `exit=${res.code}; ${res.output.trim().split(/\r?\n/).slice(0, 2).join(' | ')}`,
          };
        } finally {
          ctx.rm(rel);
        }
      },
    },
    {
      id: 'clean-text-passes',
      description: 'ordinary non-secret text passes',
      async run(ctx) {
        const rel = 'app/src/eval-clean.ts';
        ctx.write(rel, "export const label = 'Order more food';\n");
        try {
          const res = ctx.node(['tool/local-secret-scan.mjs']);
          return { pass: res.code === 0, detail: `exit=${res.code}` };
        } finally {
          ctx.rm(rel);
        }
      },
    },
    {
      id: 'real-secret-still-fails',
      description: 'a provider-shaped secret in product code still fails',
      async run(ctx) {
        const rel = 'app/src/eval-secret.ts';
        ctx.write(rel, `export const apiKey = 'sk_live_${'a'.repeat(24)}';\n`);
        try {
          const res = ctx.node(['tool/local-secret-scan.mjs']);
          return { pass: res.code !== 0, detail: `exit=${res.code}` };
        } finally {
          ctx.rm(rel);
        }
      },
    },
    {
      id: 'public-firebase-key-passes',
      description: 'the allowlisted public Firebase browser key still passes',
      async run(ctx) {
        const rel = 'app/src/eval-public.ts';
        ctx.write(rel, `export const sample = '${PUBLIC_FIREBASE_KEY}';\n`);
        try {
          const res = ctx.node(['tool/local-secret-scan.mjs']);
          return { pass: res.code === 0, detail: `exit=${res.code}` };
        } finally {
          ctx.rm(rel);
        }
      },
    },
  ],
};
