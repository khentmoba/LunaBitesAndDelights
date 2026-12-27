// Real failure: publish_evidence.mjs hardcodes the upstream GitHub repo URL.
// In a fork, sandbox, or local bare remote it prints an upstream URL that
// points at someone else's evidence branch. It must honor EVIDENCE_REPO_URL
// (or derive the URL from origin) while still refusing out-of-repo and
// non-image paths.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

export default {
  id: 'publish-evidence-repo-url',
  title: 'Evidence publisher uses the sandbox/fork repo URL',
  kind: 'tool',
  source: 'AGENTS.md proof flow; publish_evidence.mjs hardcoded GitHub URL',
  description:
    'publish_evidence must push to origin evidence and print a URL for EVIDENCE_REPO_URL (or the origin repo), not the upstream repo.',
  sandbox: { bareRemote: true },
  async setup(ctx) {
    ctx.writeBuffer('docs/evidence/eval-shot.png', PNG_1X1);
  },
  checks: [
    {
      id: 'publishes-to-origin-evidence',
      description: 'publishes the image to origin evidence branch',
      async run(ctx) {
        const res = ctx.node(['tool/publish_evidence.mjs', 'docs/evidence/eval-shot.png'], {
          env: { EVIDENCE_REPO_URL: 'https://example.test/fork/LunaBites' },
        });
        const ref = ctx.run('git', ['--git-dir', ctx.remoteDir, 'rev-parse', '--verify', 'refs/heads/evidence']);
        const show = ctx.run('git', ['--git-dir', ctx.remoteDir, 'show', 'evidence:docs/evidence/eval-shot.png']);
        return {
          pass: res.code === 0 && ref.code === 0 && show.code === 0,
          detail: `publish=${res.code} ref=${ref.code} show=${show.code}`,
        };
      },
    },
    {
      id: 'printed-url-uses-repo-url',
      description: 'printed markdown URL uses EVIDENCE_REPO_URL',
      async run(ctx) {
        const res = ctx.node(['tool/publish_evidence.mjs', 'docs/evidence/eval-shot.png'], {
          env: { EVIDENCE_REPO_URL: 'https://example.test/fork/LunaBites' },
        });
        const expected = 'https://example.test/fork/LunaBites/blob/evidence/docs/evidence/eval-shot.png?raw=true';
        return {
          pass: res.code === 0 && res.stdout.includes(expected),
          detail: res.stdout.trim().slice(0, 220),
        };
      },
    },
    {
      id: 'refuses-outside-repo',
      description: 'refuses a file outside the repo',
      async run(ctx) {
        const outside = ctx.path('../outside-eval.png');
        ctx.writeBuffer('../outside-eval.png', PNG_1X1);
        try {
          const res = ctx.node(['tool/publish_evidence.mjs', outside]);
          return { pass: res.code !== 0, detail: `exit=${res.code}` };
        } finally {
          ctx.rm('../outside-eval.png');
        }
      },
    },
    {
      id: 'refuses-non-image',
      description: 'refuses a non-image file',
      async run(ctx) {
        const res = ctx.node(['tool/publish_evidence.mjs', 'README.md']);
        return { pass: res.code !== 0, detail: `exit=${res.code}` };
      },
    },
  ],
};
