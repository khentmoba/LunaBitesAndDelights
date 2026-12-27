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

- Cache each job's exact `node_modules` set with `actions/cache` keyed by
  schema version, `runner.os`, `runner.arch`, the exact installed Node version
  from `steps.setup-node.outputs.node-version`, and the relevant lockfile
  hash(es). On a cache hit the job skips `npm ci`; on a miss it installs
  normally and the post-job step saves the cache.
- Add `--prefer-offline --no-audit --no-fund` to `npm ci` on cache misses.
- Verify every restored tree before skipping `npm ci`:
  `tool/verify-node-modules.mjs verify` checks `node_modules/.package-lock.json`,
  required marker packages, and a marker written after install containing the
  SHA-256 of the current lockfile plus Node version, platform, and arch. Any
  missing/corrupt/stale tree sets `valid=false`, so the `npm ci` fallback runs.
  A failed install never reaches the record step, so a partial tree cannot be
  saved with a valid marker.
- Cache the pinned gitleaks binary under `$RUNNER_TEMP/gitleaks-bin` keyed by
  schema version, OS, arch, and version. On a cache hit the step checks the
  binary is executable and reports the pinned version; otherwise it downloads
  and verifies the release SHA-256.
- Remove the informational `npm outdated || true` step from the `functions`
  job.

`test/site/ci-local.test.mjs` asserts every job has an `actions/cache` step
with OS/arch/Node/lockfile key coverage, a `setup-node` id, verify + record
steps, and `npm ci` guarded by `steps.deps.outputs.valid != 'true'`. It also
unit-tests the marker verifier against lockfile, Node, platform, arch, and
missing-package mismatches.

## Verification

- `node --test test/site/ci-local.test.mjs`: 25/25 pass.
- Local marker round-trip: `verify` reports `MISS` on unmarked trees and exits
  0 (fallback path); `record` writes markers; `verify` reports `OK` for all
  three trees (~0.1 s).
- `isDepsCurrent` now trusts a verified cache marker (content-based lockfile
  hash + runtime + required packages) even when a cache-restored tree has
  older mtimes than the fresh checkout's lockfile; a regression test covers
  the cache-restored-mtime case.
- `npm run ci`: all executed steps pass (see PR checks).
- Local `npm run ci` skips `npm ci` when `node_modules/.package-lock.json` is
  current, the same cache-hit behavior the workflow now gets from
  `actions/cache`.

## Risk

Low: CI-only change. Cache keys cover OS, arch, exact Node version, schema,
and every lockfile the job installs from; restored trees are verified against
the current lockfile/runtime and required packages before `npm ci` is skipped,
with an automatic `npm ci` fallback on any mismatch or partial cache. The
gitleaks cache verifies the binary version and falls back to a checksummed
download. No production code, rules, indexes, or secrets are touched.
