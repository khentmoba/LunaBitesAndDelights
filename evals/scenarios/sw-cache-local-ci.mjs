// Real failure: PR #219 (CI run 49209395674) and PR #207 (run 49046534744)
// pushed a service-worker change without a CACHE bump. `npm run ci` passed
// locally because ci-local skips the guard step as "needs PR context", then
// CI failed after push. The guard itself works; the local gate must run it.
export default {
  id: 'sw-cache-local-ci',
  title: 'Local CI catches a service-worker change without a CACHE bump',
  kind: 'tool',
  source: 'PR #219 CI run 49209395674; PR #207 CI run 49046534744',
  description:
    'Touching app/public/staff/sw.js without changing its CACHE constant must fail the local CI site job, not only GitHub CI.',
  async setup(ctx) {
    const worker = ctx.read('app/public/staff/sw.js');
    ctx.write('app/public/staff/sw.js', `${worker}\n// eval: worker logic touch without a CACHE bump\n`);
    ctx.head = ctx.commit('eval: touch staff worker without a CACHE bump');
  },
  checks: [
    {
      id: 'local-ci-catches-missing-bump',
      description: 'node tool/ci-local.mjs --job=site fails on the missing CACHE bump',
      async run(ctx) {
        const res = ctx.node(['tool/ci-local.mjs', '--job=site', '--fast', '--no-install', '--no-evidence'], {
          timeout: 240_000,
        });
        const caught = res.code !== 0 && /SW cache-bump check FAILED|CACHE version bump/i.test(res.output);
        return {
          pass: caught,
          detail: `exit=${res.code}; ${caught ? 'guard failure surfaced' : res.output.split(/\r?\n/).filter(Boolean).slice(-4).join(' | ')}`,
        };
      },
    },
    {
      id: 'guard-fails-directly',
      description: 'The guard itself fails on BASE_SHA..HEAD_SHA',
      async run(ctx) {
        const res = ctx.node(['tool/check-sw-cache-bump.mjs'], {
          env: { BASE_SHA: ctx.base, HEAD_SHA: ctx.head },
        });
        return {
          pass: res.code !== 0 && /CACHE/.test(res.output),
          detail: `exit=${res.code}`,
        };
      },
    },
    {
      id: 'bumped-worker-passes',
      description: 'A real CACHE version bump satisfies the guard',
      async run(ctx) {
        const res = ctx.node([
          '-e',
          "import('./tool/check-sw-cache-bump.mjs').then(m=>{const v=m.evaluateSwCacheBump(['app/public/staff/sw.js'],{'app/public/staff/sw.js':{base:'luna-staff-v9',head:'luna-staff-v10'}}); console.log(JSON.stringify(v));})",
        ]);
        return { pass: res.code === 0 && /"ok":true/.test(res.stdout), detail: res.output.trim().slice(0, 160) };
      },
    },
  ],
};
