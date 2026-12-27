# Compute wins: one emulator boot for rules + derived views

## Problem

The `rules` CI job ran two separate emulator sessions back to back:

- `npm run test:rules` boots the Firestore emulator (12.3 s measured locally).
- `npm run test:derived` rebuilds functions and boots the Functions +
  Firestore emulators (47.9 s measured locally).

Total: **60.2 s** and two JVM/Firebase emulator cold boots per PR. The rules
suite uses project `lunaexpress-test`; the derived-views suite uses
`demo-lunaexpress`, so they do not share data.

## Change

- Add `functions` script `test:emulator`: builds functions once via
  `scripts/build-if-needed.js` (reusing the shared prebuild), then runs both
  `test/emulator/firestore-rules.test.js` and
  `test/emulator/derived-views.test.js` inside one ephemeral
  `functions,firestore` emulator session with the derived-view cache TTL env.
- `.github/workflows/pr-checks.yml`: replace the two `rules` job steps with
  one `npm run test:emulator` step.
- Keep `test:rules` and `test:derived` scripts for targeted local runs.
- `tool/ci-local.mjs`: align `PARALLEL_WAVES.rules` and the prebuild-failure
  gate with the combined step name so the parallel local CI keeps its wave
  ordering and build-failure gating.
- `test/site/ci-local.test.mjs` asserts the combined step and that the new
  script includes both test files, `--ephemeral-emulators`,
  `build-if-needed.js`, and `LUNA_MENU_CONFIG_CACHE_TTL_MS=100`.

## Verification

- `npm run test:emulator` (functions): 21/21 tests pass, 44.1 s including the
  functions build (vs 60.2 s for the two separate runs, ~16 s saved). After
  rebasing onto the `LUNA_MENU_CONFIG_CACHE_TTL_MS=100` test speedup, the
  combined run takes 28.4 s locally (the script preserves that env).
- `node --test test/site/ci-local.test.mjs`: 23/23 pass.
- `npm run ci`: all executed steps pass (see PR checks).

## Risk

Low: test/CI-only change. The two suites already ran against separate
project IDs in the same emulator process; the combined run passed 21/21.
No production code, rules, indexes, or secrets are touched.
