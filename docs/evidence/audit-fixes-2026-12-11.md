# Audit-fix validation evidence — 2026-12-11 (same-model audit sweep)

**Source:** delegated same-model (Muse Ember 1.1, variant max) read-only audit of
`app/`, `functions/`, `tool/`, and tests against `PRODUCT.md` / `CODING_STANDARDS.md`
for bugs, performance, and reliability defects. Fixes below are code-only; the
production-gated items (B1/B2/P1/P2/R2) stay blocked per `docs/DEPLOYMENT_STATE.md` §8.

## Fixed in this PR

| ID | Finding | Fix |
| --- | --- | --- |
| B3 | `statsItemKey` sanitisation merged distinct custom-item names in daily stats | Pure function: lossy keys suffixed with an FNV-1a hash of the original (name, variant); built-ins lossless and unchanged, so historical docs read as before |
| P3 | `fitCache` unbounded module-level cache in the staff dashboard | LRU cap of 256 entries (`fitCacheSet`/`fitCacheGet`), satisfying the `CODING_STANDARDS.md` bounded-cache rule alongside `clearFitCache` |
| R1 | `verifySessionNotRevoked` fails open on Auth blips with no sustained-rate visibility | ≥20 inconclusives in 5 min emit one error-level log line (both branches), then reset |
| R3 | Duplicate window-release helpers; "uncapped" comment contradicted code | `releaseWindowSlotIfCurrent` collapsed to an alias of `releaseWindowSlot`; dead `uncapped` branches at both `verify_staff.ts` call sites collapsed to one call, comments corrected |
| R5 | PayMongo webhook trusts `(req as any).rawBody` with no HTTP-level coverage | Missing `rawBody` with a present signature header now logs at error level (distinguishable from a forged signature) |

## Validation (observed in session)

- `npm run ci -- --job=site` — 5 executed steps pass (Astro typecheck, lint, build,
  audit, storefront tests); secret-scan/service-worker/pr-proof skipped locally (CI-only).
- `npm --prefix functions test` — 379/379 pass, including 3 new regression tests:
  pure-key collision disambiguation (both call orders), R1 threshold/reset on both
  branches, R5 error-vs-warn branch. Two stale `daily_stats` expectations updated to
  the suffixed keys.
- Live B3 check on the compiled lib: `Milo.Oreo` → `Milo∕Oreo∕1fxehcn`,
  `Milo/Oreo` → `Milo∕Oreo∕1fks28y` (distinct, stable), `Shawarma Wrap (Large)`
  unchanged.
- The `daily_stats.ts` file is text again (six-character `\u0000` escape replaces the
  literal NUL); byte count with/without NUL-stripping matches.

## Review loop

Two rounds (same model, max). Round 1 caught a process-order-dependent registry in the
first B3 implementation (blocker) plus the NUL-byte and missing-bearer-counter issues;
round 2 found the NUL had survived the splice and drove the collapse fixes above.
D4/D5 ignored (subsumed by the pure redesign), D6 partially (P3 eviction test declined —
no app unit-test harness; the 9-line LRU is reviewed clean), D7 ignored
(observability-only, noted in code), D8 ignored-as-finding but fixed in passing.

## Blocked — production-gated (owner commands in DEPLOYMENT_STATE.md §8)

- B1 revoked-staff KDS read until token expiry → coordinated `firestore.rules` deploy.
- B2 unsalted PIN index → provision `STAFF_PIN_PEPPER`, bind secrets, deploy.
- P1/P2 pre-backfill scans + undeclared composites/TTLs → `firebase deploy --only firestore:indexes`, derived-views backfill.
- R2 App Check OFF → enable `enforceAppCheck` after Console metrics confirm zero drops.
- R4 `loadMenuConfig` self-seed → delete once `config/menuPublic` confirmed live.
