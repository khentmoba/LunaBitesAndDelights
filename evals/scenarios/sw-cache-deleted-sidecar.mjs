// Real failure: PR #207 (CI run 49046534744) deleted 16 dead `.json` image
// sidecars under app/public/img/ and the SW cache-bump guard demanded a CACHE
// bump for files that are neither served assets nor still present. Deleting a
// file cannot serve stale bytes; `.json` sidecars are not worker-cached media.
export default {
  id: 'sw-cache-deleted-sidecar',
  title: 'Deleted image sidecars do not demand a service-worker CACHE bump',
  kind: 'tool',
  source: 'PR #207 CI run 49046534744 (16 deleted app/public/img/*.json sidecars)',
  description:
    'Deleting .json sidecars under a worker-served asset dir must pass the guard, while real asset edits and worker edits still require a bump.',
  async setup(ctx) {
    ctx.write('app/public/img/eval-sidecar.webp.json', '{"width":1,"height":1}\n');
    ctx.write('app/public/images/eval-og.jpg.json', '{"width":1,"height":1}\n');
    ctx.base = ctx.commit('eval: add image sidecar fixtures');
    ctx.rm('app/public/img/eval-sidecar.webp.json');
    ctx.rm('app/public/images/eval-og.jpg.json');
    ctx.head = ctx.commit('eval: delete dead image sidecars');
  },
  checks: [
    {
      id: 'deleted-sidecars-pass',
      description: 'Deleting .json sidecars without a CACHE bump passes the guard',
      async run(ctx) {
        const res = ctx.node(['tool/check-sw-cache-bump.mjs'], {
          env: { BASE_SHA: ctx.base, HEAD_SHA: ctx.head },
        });
        return {
          pass: res.code === 0,
          detail: `exit=${res.code}; ${res.output.trim().split(/\r?\n/)[0] ?? ''}`,
        };
      },
    },
    {
      id: 'real-asset-edit-still-fails',
      description: 'Editing a real image asset without a bump still fails',
      async run(ctx) {
        const res = ctx.node([
          '-e',
          "import('./tool/check-sw-cache-bump.mjs').then(m=>{console.log(JSON.stringify(m.evaluateSwCacheBump(['app/public/img/favicon-32.png'])));})",
        ]);
        return { pass: res.code === 0 && /"ok":false/.test(res.stdout), detail: res.output.trim().slice(0, 160) };
      },
    },
    {
      id: 'worker-edit-still-fails',
      description: 'Editing a worker file without a bump still fails',
      async run(ctx) {
        const res = ctx.node([
          '-e',
          "import('./tool/check-sw-cache-bump.mjs').then(m=>{console.log(JSON.stringify(m.evaluateSwCacheBump(['app/public/staff/sw.js'],{'app/public/staff/sw.js':{base:'luna-staff-v9',head:'luna-staff-v9'}})));})",
        ]);
        return { pass: res.code === 0 && /"ok":false/.test(res.stdout), detail: res.output.trim().slice(0, 160) };
      },
    },
    {
      id: 'asset-with-bump-passes',
      description: 'A real asset edit with the serving worker bump passes',
      async run(ctx) {
        const res = ctx.node([
          '-e',
          "import('./tool/check-sw-cache-bump.mjs').then(m=>{console.log(JSON.stringify(m.evaluateSwCacheBump(['app/public/img/favicon-32.png','app/public/kiosk/kiosk-sw.js'],{'app/public/kiosk/kiosk-sw.js':{base:'v1',head:'v2'}})));})",
        ]);
        return { pass: res.code === 0 && /"ok":true/.test(res.stdout), detail: res.output.trim().slice(0, 160) };
      },
    },
  ],
};
