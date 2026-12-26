# TOOL CALL WINS — shoot.mjs readiness polling + parallel captures

## History audit (project ed524666, root threads)

Parsed `orchestration_v2_projection_turn_items` from the T3 state DB.

- `tool/parity/shoot.mjs` appeared in **196 root-thread calls totaling 3,424s**.
- The full parity capture took **600.9s** in the largest recorded call; a 4-screen subset (`storefront-home,staff-payments,staff-dashboard,staff-analytics`) took **112.5s**.
- The script slept fixed `settle` values (2.5s–7s per screen per viewport, ~258s of pure sleep per full 88-capture run) and captured all 88 screen/viewport pairs sequentially.

## Change

- `tool/parity/shoot.mjs` screens now declare a `ready` selector and/or `readyExpr`; the capture loop polls those conditions instead of sleeping fixed `settle` values.
- After readiness, a shared paint wait drains fonts, CSS animations, images and two animation frames before capture.
- Captures run through a small worker pool (`--concurrency=N`, default 8, capped at 8); `--concurrency=1` restores sequential capture.
- The staff auth token is fetched once per run instead of once per staff capture.

## Before / after (measured locally, same worktree)

| Check | Before | After |
|---|---|---|
| 4-screen subset (16 captures, includes emulator boot) | **111.3s** | **30.3s** (3.7x) |
| Full 22-screen parity run (88 captures, includes emulator boot) | ~344s from fixed sleeps (600.9s recorded in history) | **63.7s** at concurrency 4, **46.5s** at concurrency 8 (7.4x–12.9x) |
| Full run manifest | — | 88 screens, `timedOut: []`, `errors: []` |
| Screenshot files | — | 88 PNGs, min 17KB, total 24.8MB |

Subset screenshot comparison (`png_diff.mjs`): `staff-dashboard-390` and `staff-analytics-390` are pixel-identical; `staff-payments-390` differs only in the relative-time text (818px in a 62x18 box); `storefront-home-390` has a small subpixel layout shift (7,203px in a 627x1341 region) with all content present.

## Risk

Medium: screenshot parity output is the evidence artifact for UI PRs. Readiness selectors were verified across all 22 screens × 4 viewports with zero timeouts/errors; `--concurrency=1` is available if a slow machine needs sequential capture.
