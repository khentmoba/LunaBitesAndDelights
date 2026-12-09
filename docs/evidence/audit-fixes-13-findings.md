# Audit fixes: PIN scan narrowing, per-db caches, KDS fallthrough, server distance, emulator ports

Subagent audit (same model, max thinking) produced 13 findings; each was verified
against source before fixing. A follow-up review loop ran 4 rounds (1 blocker
caught and fixed in round 1, 1 should-guard precision fix in round 3) and ended
with VERDICT: SHIP.

## Findings fixed

1. **PIN scan narrowing (P1 perf).** `verifyPinLogin` fell through to a full
   collection scrypt scan on every index miss (i.e. every wrong PIN). Fallback
   now narrows by stored `pinFingerprint`: only docs whose fingerprint equals
   the attempted PIN's (peppered or legacy) plus never-fingerprinted docs are
   candidates. Fully fingerprinted + wrong PIN costs one dummy scrypt.
   Missing-index heal preserved (the fingerprinted owner is still verified and
   backfilled). Unit test added in `functions/test/staff_auth.test.js`.
2. **Backfill cache per-db (P2 reliability).** `isDailyStatsBackfilled` cache
   was process-global; now keyed by db handle in a WeakMap (mirrors
   `menuConfigCacheByDb`).
3. **Dashboard cache half-fresh guard (P2 reliability).** `writeCache` now
   requires both analytics and orders to succeed, not either.
4. **KDS poll timeout (P3 perf).** `getActiveOrders` poll passes
   `timeoutSecs: 60` (server scan reads up to 2,000 docs). Dashboard callers
   got the same 60s in review round 2.
5. **KDS truncated fast path (P2 reliability).** When the unordered
   `status in [...]` query caps at MAX_SCAN_DOCS+1, previously served an
   arbitrary document-ID-ordered subset. Now falls through to the ts-ordered
   paged scan. (The durable `(status, ts)` composite index switch remains the
   tracked REL-01 in `docs/DEPLOYMENT_STATE.md`; adding `orderBy('ts')` to the
   `in` query without that index would fail production with
   FAILED_PRECONDITION.) Regression test added in
   `functions/test/audit_fixes.test.js`.
6. **CDP server path guard (P2 security).** Separator-aware resolved-root
   prefix check (matches `tool/screenshot.mjs`), no sibling-prefix escape.
7. **Admin UI from role claim only (P3 bug).** `session.ts` `make()` no longer
   grants `isAdmin` to username `admin` with a staff token.
8. **Server-computed `totalDistance` (P3 bug).** `placeOrder` computes
   haversine distance from validated lat/lng against the two kitchen bases
   (mirrors `app/src/kiosk/order.ts`); client value ignored.
9. **Streamed map-image cap (P3 perf).** `fetchMapImage` streams the body and
   aborts past 5MB instead of buffering the whole response first. Chunked-
   oversize test added.
10. **`watchInactivity` disposer (P3 reliability).** Returns a teardown that
    removes every listener, clears timers, and removes the dialog. Existing
    call sites ignore it (full-page MPA cleans up via pagehide).
11. **KDS empty-publish cache guard (P3 reliability).** `publish()` and
    `dispose()` skip writing an empty board over a non-empty cached board.
12. **Manual-report lease (P3 reliability).** 60s → 120s, matching the daily
    report, so multi-chunk Telegram sends cannot outlive the lease.
13. **Emulator port env overrides (P3 reliability).** `LUNA_EMULATOR_*_PORT`
    build-time env vars (Vite define in `app/astro.config.mjs`, inline reads
    in `firebase.ts`, `menu-overrides.ts`, `feedback.ts`) with firebase.json
    defaults as fallback. Inline literal reads keep the CDP serve-time port
    rewrite matching, verified live: `build/app` rejected and `build/app-emu`
    accepted by `assertEmulatorBuild` (split-form SDK-connect literal shape,
    which production dead-code elimination removes; colon-form literals from
    menu endpoints survive in both flavors and cannot distinguish them).

## Validation

- `npm run ci -- --fast`: all 11 executed steps passed (functions TypeScript
  build, 267 unit tests, Astro type check, promise lint, storefront build,
  storefront tests, Firestore rules emulator tests, derived-views emulator
  tests, E2E order + staff + fees + nav in real Chrome). One `e2e:staff`
  failure during the session was a flake: isolated and full re-runs passed.
  Gitleaks and npm audit steps run in CI only (skipped locally by design).
- `assertEmulatorBuild('build/app')` throws; `assertEmulatorBuild('build/app-emu')`
  passes. Regression cases in `test/site/ci-local.test.mjs`.
- PIN probe against emulator `verifyStaff`: wrong PIN returns the generic
  failure (200), seeded accounts still work.
- Review loop: round 1 blocker (fingerprint equality vs attempted PIN made the
  guard a no-op) fixed with fingerprint narrowing; round 3 blocker (guard
  accepting production builds via colon-form literals) fixed with split-form
  shape. Round 4: SHIP.
