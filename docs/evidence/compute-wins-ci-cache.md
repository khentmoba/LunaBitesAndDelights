# Compute wins: cache CI dependency installs

## Problem

Every PR runs four parallel jobs that each install overlapping dependency
trees with `npm ci`:

| Job | Installs |
|---|---|
| `functions` | `functions` |
| `rules` | root + `functions` |
| `site` | root + `app` |
| `e2e` | root + `app` + `functions` |

That is 8 `npm ci` runs per PR: root 3×, `app` 2×, `functions` 3×. Measured
installed tree sizes on this checkout (`du -sm`):

- root `node_modules`: 276 MB
- `app/node_modules`: 346 MB
- `functions/node_modules`: 221 MB
- unique total: 843 MB
- extracted per PR: 3×276 + 2×346 + 3×221 = **2,183 MB** (2.6× the unique tree)

Local cold extraction with a warm npm cache (`npm ci --offline --no-audit
--no-fund`) took ~59 s per tree on Windows. Restoring the same
`functions/node_modules` from a single archive took 13.5 s (4.3× faster than
`npm ci`). The site job also downloaded the 8.3 MB gitleaks tarball on every
PR, and the functions job ran an informational `npm outdated || true` registry
call that gates nothing.

## Change

`.github/workflows/pr-checks.yml`:

- Cache each job's exact `node_modules` set with `actions/cache` keyed by the
  relevant lockfile hash(s), OS, and Node 22. On a cache hit the job skips
  `npm ci`; on a miss it installs normally and the post-job step saves the
  cache.
- Add `--prefer-offline --no-audit --no-fund` to `npm ci` on cache misses.
- Cache the pinned gitleaks binary under `$RUNNER_TEMP/gitleaks-bin` keyed by
  version; the download/extract only runs on a cache miss.
- Remove the informational `npm outdated || true` step from the `functions`
  job.

`test/site/ci-local.test.mjs` now asserts every job has an `actions/cache`
step and that the `npm outdated` step is gone.

## Verification

- `node --test test/site/ci-local.test.mjs`: 23/23 pass.
- `npm run ci -- --fast --job=site` and `--job=functions`: all executed steps
  pass (see PR checks).
- Local `npm run ci` skips `npm ci` when `node_modules/.package-lock.json` is
  current, the same cache-hit behavior the workflow now gets from
  `actions/cache`.

## Risk

Medium: CI-only change. Cache keys include every lockfile the job installs
from, so a lockfile change misses the cache and falls back to `npm ci`. No
production code, rules, indexes, or secrets are touched.
