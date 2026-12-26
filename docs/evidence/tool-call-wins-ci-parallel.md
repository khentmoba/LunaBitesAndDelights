# TOOL CALL WINS — parallel local CI, prebuild once, skip duplicate tsc

## History audit (project ed524666, root threads)

Parsed `orchestration_v2_projection_turn_items` from the T3 state DB (63,888 tool calls, 144.5h total; 30,940 root-thread calls, 104.2h).

- `npm run ci`: **424 root-thread calls, 42,300s total (11.75h), mean 99.8s, p50 90s, p90 177s**.
- Parsed step totals across 311 recorded runs:
  - `e2e › E2E order + staff + fees + nav flows`: 57 runs, 4,149s, mean 72.8s
  - `rules › Derived views tests`: 111 runs, 3,587s, mean 32.3s
  - `site › Astro type check`: 154 runs, 1,252s, mean 8.1s
  - `rules › Firestore rules tests`: 109 runs, 1,228s, mean 11.3s
  - `site › Storefront tests`: 164 runs, 1,146s, mean 7.0s
  - `npm ci` steps (functions/app/root): ~3,353s across ~97 runs, mean 30–40s each
  - `functions › Unit tests`: 106 runs, 840s, mean 7.9s
  - `site` + `functions` lint: 254 runs, ~1,394s

The old local runner ran `site` in parallel with `functions` → `rules`, then `e2e` last alone; steps inside each job ran sequentially, and `functions` built `tsc` three times per run (`build`, `npm test`, `test:derived`).

## Change

- `tool/ci-local.mjs` now installs missing deps for the selected jobs in parallel before loading the workflow, prebuilds `functions/lib` and the emulator storefront (`build/app-emu`) once, then runs all selected jobs with independent steps in parallel waves (`buildWaves`):
  - `site`: secret scan, astro check, lint, build, audit together; storefront tests + proof after the build.
  - `functions`: build first; lint, unit tests, outdated, audit together.
  - `rules`: rules tests + derived views tests together.
  - `e2e`: Ensure Chrome, then e2e; runs alongside the other jobs because its builds are prebuilt before the wave starts.
- `--serial` / `--verbose` keeps the old sequential step order; `--job`, `--fast`, `--no-install`, `--install`, `--strict`, `--timeout-ms` behavior is preserved.
- `tool/e2e.mjs` exports `functionsNeedBuild()` / `appEmuNeedsBuild()` so the prebuild phase uses the same freshness checks as `npm run e2e`.
- `functions/scripts/build-if-needed.js` + `functions/package.json`: `npm test` and `test:derived` skip the duplicate `tsc` when `functions/lib` is already fresh (standalone runs still build when stale).
- `test/site/ci-local.test.mjs` adds a wave-grouping test; `docs/ARCHITECTURE.md` documents the new scheduling.

## Before / after (measured locally, same worktree)

| Check | Before | After |
|---|---|---|
| Full `npm run ci` | **160.9s** | **61.3s** (2.6x) |
| `site` job | ~27s | **17.4s** |
| `functions` job | ~28s | **11.5s** |
| `rules` job (without the separate TTL PR) | ~62s | **~48s** (parallel rules + derived; derived 48s) |
| `e2e` step | 70s (run alone) | **55–57s** (runs alongside rules/site/functions) |
| `--setup-only` with only `functions/node_modules` missing | root serial then app/functions | **20.3s** (root/app skipped, functions installed) |
| `--job=site --serial` | 26s | **26.0s** (sequential path preserved) |

All 15 executed steps pass; `test/site/ci-local.test.mjs` 24 tests pass.

## Risk

Medium: scheduling changes in the local CI runner. The sequential `--serial`/`--verbose` path is unchanged, prebuilds use the same freshness checks as `tool/e2e.mjs`, and the wave map is pinned by tests.
