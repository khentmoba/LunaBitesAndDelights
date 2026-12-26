# Compute wins: blobless fetch when publishing evidence

## Problem

`tool/publish_evidence.mjs` fetches the orphan `evidence` branch on every
publish so it can read the existing tree and append a commit. The branch holds
the proof images moved off `main` (550 images, about 206 MB per
`docs/evidence/agent-environment.md`). In a fresh worktree or CI runner that
fetch downloads every historical image blob even though the script only needs
the tree entries and the new image.

Measured against the real repository in a fresh temp repo:

- `git fetch --filter=blob:none --no-tags origin +refs/heads/evidence:refs/remotes/origin/evidence`
  took 1.76 s and left a 128 KB `.git` (979 tree entries, 116 commits).
- `git read-tree`, `git ls-files --stage`, and `git write-tree` against the
  fetched tree all worked without fetching any image blobs.

## Change

`tool/publish_evidence.mjs`:

- Fetch the evidence branch with `--filter=blob:none --no-tags` by default.
- Fall back to a normal fetch if the server does not support partial clone.
- Export `evidenceFetchArgs()` so the argument shape is testable.

`test/site/ci-local.test.mjs` asserts the default fetch is blobless and the
fallback is not.

## Verification

- `node --test test/site/ci-local.test.mjs`: 24/24 pass.
- Temp-repo partial-clone simulation against the real repository: fetch 1.76 s
  / 128 KB `.git`; `read-tree` + `ls-files --stage` + `write-tree` succeeded.
- `npm run ci`: all executed steps pass (see PR checks).

## Risk

Low: tooling-only change. The script still commits through a temporary index
and pushes only the new blob/commit; existing blobs stay on the remote. A
server without partial-clone support falls back to the previous fetch.
