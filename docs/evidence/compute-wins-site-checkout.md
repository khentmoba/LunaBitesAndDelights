# Compute wins: blobless checkout for the site CI job

## Problem

The `site` job is the only PR job that checks out full git history
(`fetch-depth: 0`) so gitleaks can scan the PR commit range and the
`BASE...HEAD` diff checks can resolve the merge base. That also downloads
every historical blob in the repository.

Measured on this checkout (591 commits):

| Clone | Time | `.git` size |
|---|---:|---:|
| Full clone (`git clone --no-tags file://...`) | 29.2 s | 315 MB |
| Shallow clone (`--depth=1`) | 3.7 s | 43 MB |
| Blobless partial clone (`--filter=blob:none`, then checkout HEAD) | 2.4 s + 9.4 s | 44 MB |

The full-history clone moves ~272 MB more than the blobless clone on every
PR. The blobless clone still has every commit and tree, so `git log
BASE..HEAD`, `git diff BASE...HEAD`, and `git show BASE:file` keep working;
only missing blobs are fetched on demand (one `git show` of a changed file
took ~0.9 s in the test clone).

## Change

`.github/workflows/pr-checks.yml`: add `filter: blob:none` to the `site`
job's `actions/checkout` step while keeping `fetch-depth: 0`.

`test/site/ci-local.test.mjs` asserts the site checkout keeps the blobless
filter.

## Verification

- `node --test test/site/ci-local.test.mjs`: 23/23 pass.
- Partial-clone simulation against the real repository: `git diff --name-only
  HEAD~1...HEAD`, `git show HEAD~1:app/public/staff/sw.js`, and `git log
  --oneline HEAD~3..HEAD` all succeeded.
- `npm run ci`: all executed steps pass (see PR checks).

## Risk

Medium: CI-only change. Full commit history and merge-base remain available,
so gitleaks still scans every commit in `BASE..HEAD`; changed-file blobs are
fetched lazily. No production code, rules, indexes, or secrets are touched.
