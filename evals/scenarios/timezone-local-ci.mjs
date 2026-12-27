// Real failure: PR #163 — a new storefront test hardcoded a PHT-local hour
// (09:00) for a UTC timestamp; it passed locally (UTC+8) and failed in CI
// (UTC). ci-local inherited the developer's local TZ instead of matching
// GitHub Actions' UTC environment.
export default {
  id: 'timezone-local-ci',
  title: 'Local CI runs tests under UTC like GitHub Actions',
  kind: 'tool',
  source: 'PR #163 (tile test hardcoded PHT 09:00; CI UTC produced 01:00)',
  description:
    'A test that only passes in UTC+8 must fail the local CI site job, because CI runs in UTC.',
  async setup(ctx) {
    ctx.write(
      'test/site/eval-tz.test.mjs',
      [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('eval-tz: local-time assertion that only passes in UTC+8', () => {",
        "  assert.equal(new Date('2026-12-10T01:00:00Z').getHours(), 9, 'eval-tz: must fail under UTC');",
        '});',
        '',
      ].join('\n'),
    );
    ctx.head = ctx.commit('eval: add PHT-only timezone test');
  },
  checks: [
    {
      id: 'local-ci-runs-utc',
      description: 'ci-local site job fails the PHT-only test (runs under UTC)',
      async run(ctx) {
        const res = ctx.node(['tool/ci-local.mjs', '--job=site', '--fast', '--no-install', '--no-evidence'], {
          env: { TZ: 'Asia/Manila' },
          timeout: 240_000,
        });
        return {
          pass: res.code !== 0 && /eval-tz/.test(res.output),
          detail: `exit=${res.code}; ${res.output.split(/\r?\n/).filter((l) => /eval-tz|FAIL|not ok/.test(l)).slice(-3).join(' | ')}`,
        };
      },
    },
  ],
};
