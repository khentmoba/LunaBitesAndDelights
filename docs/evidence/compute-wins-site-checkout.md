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

`.github/workflows/pr-checks.yml`:

- Add `filter: blob:none` to the `site` job's `actions/checkout` step while
  keeping `fetch-depth: 0`.
- Add a `Verify PR history and blobs for gitleaks` step before the scan:
  asserts the checkout is not shallow, both `BASE_SHA` and `HEAD_SHA` commits
  exist, the merge base resolves, `git diff --numstat BASE...HEAD` can read
  every changed blob, and `git rev-list --count BASE..HEAD` is non-empty. If
  the lazy blob fetch fails, it falls back to
  `git fetch --refetch --filter=blob:limit=100m --no-tags origin` and re-checks
  the diff before gitleaks runs. A failure stops the job rather than letting
  gitleaks scan an incomplete range.

`test/site/ci-local.test.mjs` asserts the blobless filter and the history/blob
verification step (including the fallback command).

## Verification

- `node --test test/site/ci-local.test.mjs`: 23/23 pass.
- Partial-clone simulation against the real repository: `git diff --name-only
  HEAD~1...HEAD`, `git show HEAD~1:app/public/staff/sw.js`, and `git log
  --oneline HEAD~3..HEAD` all succeeded; the verification script passed on a
  4-commit range (`PR history verified: 4 commit(s), changed blobs readable`).
- Gitleaks 8.30.0 on a blobless partial clone: planted a Stripe test key in an
  earlier commit and removed it in the next commit; `gitleaks detect --source .
  --config .gitleaks.toml --redact --log-opts="HEAD~2..HEAD"` exited 1 and
  reported the secret from the earlier commit, matching the full-clone result.
- `npm run ci`: all executed steps pass (see PR checks).

## Risk

Low: CI-only change. Full commit history and merge-base remain available, so
gitleaks still scans every commit in `BASE..HEAD`; changed-file blobs are
fetched lazily and verified before the scan, with a full-blob refetch fallback
if lazy fetch fails. A failed verification stops the job instead of passing
an incomplete scan. No production code, rules, indexes, or secrets are
touched.
