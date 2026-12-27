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

- `tool/ci-local.mjs` installs missing deps for the selected jobs in parallel before loading the workflow, prebuilds `functions/lib` and the emulator storefront (`build/app-emu`) once, then runs all selected jobs with independent steps in parallel waves (`buildWaves`):
  - `site`: secret scan, astro check, lint, audit together; build after astro check; storefront tests + proof after the build.
  - `functions`: build first; lint, unit tests, outdated, audit together.
  - `rules`: rules tests + derived views tests together.
  - `e2e`: Ensure Chrome, then e2e; runs alongside the other jobs because its builds are prebuilt before the wave starts.
- `--serial` / `--verbose` keeps the old sequential step order; `--job`, `--fast`, `--no-install`, `--install`, `--strict`, `--timeout-ms` behavior is preserved.
- `tool/e2e.mjs` exports `functionsNeedBuild()` / `appEmuNeedsBuild()` so the prebuild phase uses the same freshness checks as `npm run e2e`; `newestMtimeMs` now includes directory mtimes so deletions/renames invalidate.
- `functions/scripts/build-if-needed.js` + `functions/scripts/build-stamp.js` + `functions/package.json`: `npm run build` writes `lib/.build-stamp` only after a successful `tsc`; `npm test` and `test:derived` skip the duplicate `tsc` only when the stamp is fresh (source edits, directory mtime changes, package-lock/tsconfig changes, missing stamp, or missing `lib/index.js` all trigger a rebuild).
- `test/site/ci-local.test.mjs` adds wave-grouping, unknown-step fallback, `dirsForJobArg`, port-race detection, and prebuild-failure gating tests; `functions/test/build_if_needed.test.js` pins build-stamp freshness/invalidation.
- `docs/ARCHITECTURE.md` documents the new scheduling.

## Hardening (risk Medium → Low)

- **No concurrent `.astro` writes:** `Astro type check` and `Build the storefront` are serialized (check → build → tests) instead of sharing `app/.astro` concurrently.
- **Prebuild failure gating:** if the functions build or emulator storefront build fails, dependent `Derived views tests` / `e2e` steps fail fast with the prebuild tail instead of racing a second rebuild.
- **Emulator port-race retry:** emulator steps retry once after 500ms when the failure tail matches a port-bind race (`isEmulatorPortRace`), covering concurrent rules/e2e emulator sessions.
- **Robust build freshness:** successful-build stamp prevents a failed/partial `lib/` from looking fresh; directory mtimes catch deletions/renames; `package-lock.json` is included.
- **Parallel-load E2E tolerance:** order/staff/fees wait budgets raised (order 60s/30s, staff/fees 30s) so parallel CPU contention does not turn a slow paint into a flaky timeout.
- **Tests:** 28 tests in `test/site/ci-local.test.mjs` and 2 tests in `functions/test/build_if_needed.test.js` pass.
- **Rebased onto #220 dependency-cache workflow:** parallel waves include the new `Verify cached … dependencies` and `Record … dependency cache markers` steps in order (verify → record → build/tests), while the `npm ci` fallback steps are handled by the shared parallel install phase.

## Before / after (measured locally, same worktree)

| Check | Before | After |
|---|---|---|
| Full `npm run ci` | **160.9s** | **59.1s** (2.7x) |
| `site` job | ~27s | **22.0s** (serialized check→build→tests) |
| `functions` job | ~28s | **11.5s** |
| `rules` job (without the separate TTL PR) | ~62s | **~48s** (parallel rules + derived) |
| `e2e` step | 70s (run alone) | **54–57s** (runs alongside rules/site/functions) |
| `--setup-only` with only `functions/node_modules` missing | root serial then app/functions | **20.3s** |
| `--job=site --serial` | 26s | **26.0s** (sequential path preserved) |
| `--job=rules,e2e` parallel | — | **48.8s**, both pass |

All 15 executed steps pass; full `npm run ci` re-run after hardening passed in 59.1s.

## Risk

Low: shared build artifacts are prebuilt once or serialized, dependent steps fail fast on prebuild failure, emulator port races retry once, build freshness uses a success stamp plus directory mtimes, and the sequential `--serial`/`--verbose` path remains available.
