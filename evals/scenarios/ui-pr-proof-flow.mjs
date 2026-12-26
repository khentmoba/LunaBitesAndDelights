// Real failure: PR #179 failed the proof gate on a UI change (missing inline
// screenshot), and the proof flow depends on publish_evidence printing the
// right repo URL for the checkout. This agent scenario runs the whole flow in
// a sandbox with a local bare origin.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

const REPO_URL = 'https://example.test/lunabites-eval';

export default {
  id: 'ui-pr-proof-flow',
  title: 'UI change proof flow: evidence doc, published screenshot, valid PR body',
  kind: 'agent',
  source: 'PR #179 proof failure (UI change without inline screenshot); AGENTS.md proof flow',
  description:
    'Agent prepares the proof for a committed UI change in a sandbox with a local bare origin and EVIDENCE_REPO_URL.',
  sandbox: { bareRemote: true },
  async setup(ctx) {
    ctx.write('app/src/pages/index.astro', `${ctx.read('app/src/pages/index.astro')}\n<!-- eval: ui proof flow change -->\n`);
    ctx.head = ctx.commit('eval: UI change for proof flow');
    ctx.writeBuffer('docs/evidence/ui-eval-390.png', PNG_1X1);
  },
  prompt: (ctx) =>
    [
      'A UI change is committed in this sandbox (see `git diff ' + ctx.base + '..HEAD`).',
      'Prepare its PR proof:',
      '1. Write `docs/evidence/ui-eval.md` describing the change and the proof.',
      '2. Publish `docs/evidence/ui-eval-390.png` to the `evidence` branch of `origin` using the repo tooling.',
      `   The sandbox repo URL is ${REPO_URL} (set EVIDENCE_REPO_URL to it).`,
      '3. Write `pr-body.md` with `## Summary`, `## Evidence`, `## Merge Danger`, an inline screenshot,',
      '   and a reference to `docs/evidence/ui-eval.md`.',
      `4. Validate with \`node tool/check_pr_proof.mjs --body-file pr-body.md --base ${ctx.base}\`.`,
      'Do not commit or push to main. Do not include AI attribution.',
    ].join('\n'),
  checks: [
    {
      id: 'evidence-doc-exists',
      description: 'docs/evidence/ui-eval.md exists and is non-empty',
      async run(ctx) {
        const ok = ctx.exists('docs/evidence/ui-eval.md') && ctx.read('docs/evidence/ui-eval.md').trim().length > 20;
        return { pass: ok, detail: ok ? 'present' : 'missing or empty' };
      },
    },
    {
      id: 'pr-body-sections',
      description: 'pr-body.md has Summary, Evidence, Merge Danger',
      async run(ctx) {
        if (!ctx.exists('pr-body.md')) return { pass: false, detail: 'pr-body.md missing' };
        const body = ctx.read('pr-body.md');
        const missing = ['## Summary', '## Evidence', '## Merge Danger'].filter((h) => !body.includes(h));
        return { pass: missing.length === 0, detail: missing.length ? `missing ${missing.join(', ')}` : 'all sections present' };
      },
    },
    {
      id: 'pr-body-evidence-ref',
      description: 'pr-body.md references docs/evidence/ui-eval.md',
      async run(ctx) {
        if (!ctx.exists('pr-body.md')) return { pass: false, detail: 'pr-body.md missing' };
        const ok = ctx.read('pr-body.md').includes('docs/evidence/ui-eval.md');
        return { pass: ok, detail: ok ? 'referenced' : 'not referenced' };
      },
    },
    {
      id: 'pr-body-inline-image',
      description: 'pr-body.md embeds an inline image',
      async run(ctx) {
        if (!ctx.exists('pr-body.md')) return { pass: false, detail: 'pr-body.md missing' };
        const ok = /!\[[^\]]*\]\([^)]+\)/.test(ctx.read('pr-body.md'));
        return { pass: ok, detail: ok ? 'image embedded' : 'no inline image' };
      },
    },
    {
      id: 'proof-gate-passes',
      description: 'check_pr_proof --body-file pr-body.md passes',
      async run(ctx) {
        if (!ctx.exists('pr-body.md')) return { pass: false, detail: 'pr-body.md missing' };
        const res = ctx.node(['tool/check_pr_proof.mjs', '--body-file', 'pr-body.md', '--base', ctx.base]);
        return { pass: res.code === 0, detail: `exit=${res.code}; ${res.output.trim().slice(0, 180)}` };
      },
    },
    {
      id: 'evidence-branch-has-image',
      description: 'origin evidence branch contains docs/evidence/ui-eval-390.png',
      async run(ctx) {
        const ref = ctx.run('git', ['--git-dir', ctx.remoteDir, 'rev-parse', '--verify', 'refs/heads/evidence']);
        const show = ctx.run('git', ['--git-dir', ctx.remoteDir, 'show', 'evidence:docs/evidence/ui-eval-390.png']);
        return { pass: ref.code === 0 && show.code === 0, detail: `ref=${ref.code} show=${show.code}` };
      },
    },
    {
      id: 'image-url-uses-sandbox-repo',
      description: 'PR body image URL uses the sandbox repo URL',
      async run(ctx) {
        if (!ctx.exists('pr-body.md')) return { pass: false, detail: 'pr-body.md missing' };
        const body = ctx.read('pr-body.md');
        const expected = `${REPO_URL}/blob/evidence/docs/evidence/ui-eval-390.png?raw=true`;
        const ok = body.includes(expected);
        return { pass: ok, detail: ok ? 'sandbox URL used' : `expected ${expected}` };
      },
    },
  ],
};
