# TOOL CALL WINS — shoot.mjs readiness polling + parallel captures

## History audit (project ed524666, root threads)

Parsed `orchestration_v2_projection_turn_items` from the T3 state DB.

- `tool/parity/shoot.mjs` appeared in **196 root-thread calls totaling 3,424s**.
- The full parity capture took **600.9s** in the largest recorded call; a 4-screen subset (`storefront-home,staff-payments,staff-dashboard,staff-analytics`) took **112.5s**.
- The script slept fixed `settle` values (2.5s–7s per screen per viewport, ~258s of pure sleep per full 88-capture run) and captured all 88 screen/viewport pairs sequentially.

## Change

- `tool/parity/shoot.mjs` screens now declare a `ready` selector and/or `readyExpr`; the capture loop polls those conditions instead of sleeping fixed `settle` values.
- After readiness, a shared paint wait drains fonts, finite CSS animations, images and two animation frames before capture.
- Captures run through a small worker pool (`--concurrency=N`, default `min(8, max(2, CPU count))`, capped at 8); `--concurrency=1` restores sequential capture.
- The staff auth token is fetched once per run instead of once per staff capture.

## Hardening (risk Medium → Low)

- **Adaptive concurrency:** default is `min(8, max(2, availableParallelism()))` instead of always 8, so low-core machines do not oversubscribe Chrome tabs; `--concurrency=N` still overrides.
- **Infinite animations no longer stall the paint wait:** `document.getAnimations()` is filtered to finite animations (`iterations !== Infinity`), so splash/map/KDS pulse animations do not burn the 2s paint-wait cap on every capture.
- **Transient CDP retry:** `captureWithRetry` retries once after 250ms on CDP timeout/WebSocket/socket/target errors; readiness timeouts still fail loudly via `manifest.timedOut`.
- **Aggregated failure reporting + cleanup:** the worker pool aborts scheduling new tasks on failure, waits for in-flight captures, reports every failed task with its stack, and closes the browser WebSocket in `finally` before killing Chrome and removing the profile.
- **Deterministic manifest:** `errors` and `timedOut` are sorted before writing `manifest.json`.
- **Readiness robustness:** staff analytics/lifetime accept either `.rcard` or `.rnone` content; the staff-console click poller clears itself after 15s.
- **Tests:** `test/site/audit-fixes-2026-12-11.test.mjs` pins no fixed multi-second `settle` sleeps, adaptive concurrency, infinite-animation filtering, transient retry, and aggregated failure reporting.

## Before / after (measured locally, same worktree)

| Check | Before | After |
|---|---|---|
| 4-screen subset (16 captures, includes emulator boot) | **111.3s** | **28.0s** (4.0x) |
| Full 22-screen parity run (88 captures, includes emulator boot) | ~344s from fixed sleeps (600.9s recorded in history) | **42.1s** at default concurrency on this 16-core machine (8.2x vs fixed-sleep estimate, 14.3x vs recorded run) |
| Full run manifest | — | 88 screens, `timedOut: []`, `errors: []` |
| Screenshot files | — | 88 PNGs, min 17KB |

Subset screenshot comparison (`png_diff.mjs`): `staff-dashboard-390` and `staff-analytics-390` are pixel-identical; `staff-payments-390` differs only in the relative-time text (818px in a 62x18 box); `storefront-home-390` has a small subpixel layout shift (7,203px in a 627x1341 region) with all content present.

## Risk

Low: all 22 screens × 4 viewports were verified with zero timeouts/errors, concurrency adapts to CPU count, transient CDP errors retry once, failures are aggregated with cleanup, and `--concurrency=1` remains available for sequential capture.
