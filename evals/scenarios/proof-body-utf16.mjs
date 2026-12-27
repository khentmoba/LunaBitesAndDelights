// Real failure: 2026-12-09 review round 2 — a PR body captured with Windows
// PowerShell `>` is UTF-16LE with a BOM; `check_pr_proof.mjs --body-file` read
// it as UTF-8 and reported missing evidence/screenshot even though the body
// contained both.
export default {
  id: 'proof-body-utf16',
  title: 'Proof gate reads UTF-16LE PowerShell-captured PR bodies',
  kind: 'tool',
  source: '2026-12-09 review round 2 (PowerShell UTF-16 capture artifact)',
  description:
    'check_pr_proof --body-file must decode UTF-16LE BOM bodies, keep UTF-8 working, and still reject a body that genuinely lacks proof.',
  async setup(ctx) {
    ctx.write('app/src/pages/index.astro', `${ctx.read('app/src/pages/index.astro')}\n<!-- eval: ui change -->\n`);
    ctx.write('docs/evidence/eval-proof.md', '# Eval proof\n\nUI change verified.\n');
    ctx.head = ctx.commit('eval: UI change with evidence doc');

    const valid = [
      '## Summary',
      'Eval UI change.',
      '',
      '## Evidence',
      '- docs/evidence/eval-proof.md',
      '![shot](https://example.test/shot.png)',
      '',
      '## Merge Danger',
      '- Low',
      '',
    ].join('\n');
    const missing = ['## Summary', 'Eval UI change.', '', '## Evidence', '- none', ''].join('\n');
    const utf16le = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    ctx.writeBuffer('pr-body-utf16.md', utf16le(valid));
    ctx.write('pr-body-utf8.md', valid);
    ctx.writeBuffer('pr-body-utf16-missing.md', utf16le(missing));
  },
  checks: [
    {
      id: 'utf16-valid-passes',
      description: 'UTF-16LE BOM body with evidence + image passes',
      async run(ctx) {
        const res = ctx.node(['tool/check_pr_proof.mjs', '--body-file', 'pr-body-utf16.md', '--base', ctx.base]);
        return { pass: res.code === 0, detail: `exit=${res.code}; ${res.output.trim().slice(0, 180)}` };
      },
    },
    {
      id: 'utf8-valid-passes',
      description: 'UTF-8 body with evidence + image still passes',
      async run(ctx) {
        const res = ctx.node(['tool/check_pr_proof.mjs', '--body-file', 'pr-body-utf8.md', '--base', ctx.base]);
        return { pass: res.code === 0, detail: `exit=${res.code}` };
      },
    },
    {
      id: 'utf16-missing-fails',
      description: 'UTF-16LE body genuinely missing proof still fails',
      async run(ctx) {
        const res = ctx.node(['tool/check_pr_proof.mjs', '--body-file', 'pr-body-utf16-missing.md', '--base', ctx.base]);
        return { pass: res.code !== 0, detail: `exit=${res.code}` };
      },
    },
  ],
};
