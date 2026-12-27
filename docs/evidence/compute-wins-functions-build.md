# Compute wins: stop rebuilding functions twice in CI

## Problem

The `functions` CI job runs `npm run build` (TypeScript) and then
`npm test`, whose script is `npm run build && node --test "test/*.test.js"`.
The second build recompiles the same sources immediately after the first one.

Measured locally on this checkout:

- `npm test` (build + tests): 13.9 s
- `node --test "test/*.test.js"` (tests only): 10.4 s
- Cold `npm run build`: ~11 s

The duplicate build costs one extra `tsc` pass per PR (roughly 3.5–11 s of
CPU depending on cache/disk state).

## Change

- Add `functions` script `test:unit`: `node --test "test/*.test.js"`.
- `.github/workflows/pr-checks.yml`: the `functions` job's `Unit tests` step
  runs `npm run test:unit` after the existing `TypeScript build` step.
- Keep `npm test` as `npm run build && node --test ...` so local `npm test`
  still works from a clean checkout.
- `test/site/ci-local.test.mjs` asserts the CI step uses `test:unit` and that
  `test:unit` does not rebuild.

## Verification

- `node --test test/site/ci-local.test.mjs`: 23/23 pass.
- `npm run ci`: all executed steps pass (see PR checks).

## Risk

Low: CI/test-script-only change. The build step still runs before the unit
tests in the same job; `npm test` behavior is unchanged locally.
