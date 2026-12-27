# TOOL CALL WINS — audit-proof-round24 fake timers + fail-fast

## History audit (project ed524666, root threads)

Parsed `orchestration_v2_projection_turn_items` from the T3 state DB.

- `node tool/audit-proof-round24.mjs` appeared in **12 root-thread tool calls totaling 2,115s**.
- Two recorded runs hung for **805.2s** and **788.1s** after a failing assertion: jsdom windows keep timers alive, so the process never exited.
- A clean run took **9.94s**, almost all of it the script's fixed `await new Promise((r) => setTimeout(r, 8500))` wait for the watchdog's 8s timeout.

## Change

- `tool/audit-proof-round24.mjs` now captures jsdom `setTimeout`/`setInterval` callbacks with a small `fakeTimers` helper and fires the watchdog's 8,000ms timeout on demand instead of sleeping 8.5s.
- The script body is wrapped in `try/catch/finally`: jsdom windows are closed and the process exits with code 1 on failure (and code 0 on success), so a failed assertion can no longer hang the tool call.

## Before / after (measured locally, same worktree)

| Check | Before | After |
|---|---|---|
| `node tool/audit-proof-round24.mjs` (passing run) | **9.94s** | **0.79s** (12.6x) |
| Forced-assertion-failure run | hung (805s recorded in history) | **0.69s**, exit code 1 |
| All 7 behavioral proof groups | pass | pass |

## Risk

Low: proof/test script only; no product code or CI workflow changes.
