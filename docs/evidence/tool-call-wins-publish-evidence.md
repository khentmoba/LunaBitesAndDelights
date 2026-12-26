# TOOL CALL WINS — publish_evidence batch git operations

## History audit (project ed524666, root threads)

Parsed `orchestration_v2_projection_turn_items` from the T3 state DB.

- `node tool/publish_evidence.mjs` appeared in **68 root-thread calls totaling 664s** (mean 9.8s, p50 9.2s).
- The bulk publish of 550 evidence images took **122.6s**. The script spawned one `git hash-object -w` process per file and one `git ls-files --stage` process per entry, plus separate `git ls-remote` and `git fetch` network round trips.

## Change

- `tool/publish_evidence.mjs` hashes all files in one `git hash-object -w --stdin-paths` call (falling back to per-file only if a path contains a newline).
- Collision checks read the evidence index once with `git ls-files --stage -z` and build a path→blob map instead of spawning git per entry.
- `remoteTip()` fetches the evidence branch tip in one round trip; `ls-remote` is only used to distinguish a missing branch from a real fetch failure.

Collision refusal, idempotent re-publish, missing-branch first publish, and retry behavior are preserved.

## Before / after (measured locally, scratch bare remote)

| Check | Before | After |
|---|---|---|
| 550-file publish (local bare remote, includes fetch + push) | **36.8s** | **3.0s** (12.2x) |
| 550-file local git ops (hash-object + ls-files) | 38.4s | **0.33s** (116x) |
| 50-file publish | — | 1.4s |
| First publish / idempotent re-publish / collision refusal | pass | pass |

History's 122.6s GitHub bulk publish was dominated by the same per-file git spawns; the new path removes ~38s of local process spawns plus one network round trip.

## Risk

Low: tooling script only; same collision refusal, idempotency, and retry semantics, verified against a scratch bare remote.
