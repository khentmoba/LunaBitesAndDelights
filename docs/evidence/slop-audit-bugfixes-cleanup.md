# Slop-audit bug fixes + safe dead-code cleanup

Scope: the five real bugs from the slop audit plus the confirmed Low-risk dead-code/test-slop removals. No `MAPTILER_KEY` fallback removal, no large deduplication refactor, no source-regex test rewrite, no `firebase deploy`, and no `firestore.rules` edits.

## Bug fixes

1. **Verified-empty kiosk menu refresh** — `app/src/pages/kiosk/menu.astro`
   - `fetchLiveConfig` now always calls `applyOverridesToMenu(config)`, including for a verified-empty `{ items: {}, customItems: {} }` config. This clears stale price/stock overrides, hidden rows, and deleted custom cards after staff remove the last override.
   - Regression test: `test/site/menu-overrides.test.mjs` — boots the built kiosk menu page, applies a non-empty config (price override, out-of-stock, custom item), dispatches a persisted `pageshow` with a verified-empty config, and asserts the base price returns, the row is visible again, and the custom card is removed.

2. **`ci-local` test no longer mutates tracked `app/src/data/menu.ts`** — `test/site/ci-local.test.mjs`, `tool/local-secret-scan.mjs`
   - `scanDiffScope`/`collectDiffFiles` accept an injected git reader for tests; the test supplies a fake tracked-file diff and asserts the tracked file is unchanged. This removes the parallel-test/crash corruption risk.

3. **`check-prod-config` preserves declared TTL `fieldPath`** — `functions/scripts/check-prod-config.js`
   - `declaredFirestoreIndexes` now returns `{ collectionGroup, fieldPath }` entries; `main()` fetches that exact field instead of hardcoding `expireAt`; `evaluateFirestoreIndexHealth` checks the declared field path.
   - Regression test: `functions/test/prod_config.test.js` — a `sessions.purgeAt` TTL override is checked against `purgeAt`, not `expireAt`.

4. **`ci-local` variant check reads `MenuVariant.label`** — `test/site/ci-local.test.mjs`
   - Fixed `v.name` → `v.label`; the existing cart-fixture test now works when a variant is added.

5. **Stale kiosk service-worker comment** — `app/public/kiosk/flutter_service_worker.js`
   - Corrected the comment to note that the TypeScript kiosk registers `/kiosk/kiosk-sw.js` for the same scope.

## Safe dead-code / test-slop removals

Removed confirmed zero-production-caller code and tests:

- `functions/src/util/security.ts`: `checkFixedWindowRateLimit` (27 lines) and `releaseWindowSlotIfCurrent` alias (25 lines), plus their dedicated/tripwire tests.
- `functions/src/orders/order_status.ts`: deprecated `orderStatusRateKey` (12 lines) and its test/import.
- `app/src/kiosk/handoff.ts`: test-only `isSamePinnedLocation` (18 lines), legacy `telegramSent` receipt field/validation (3 lines), and its test.
- `app/src/staff/reports.ts`: unused `Report.loadMsg` (3 lines).
- `app/src/staff/console.ts`: `phtDateLabelOf` pass-through wrapper (6 lines); callers use `phtDateLabel` directly.
- `app/src/kiosk/checkout-submit.ts`: duplicate `phtStamp` (14 lines); uses `localStamp`.
- `app/src/kiosk/payment-host.ts`: orphaned duplicate JSDoc line.
- `functions/src/payments/payment_exceptions.ts`: unused `resolvePaymentException` `count` echo (2 lines) and inline `isMissingIndex` duplicate (4 lines; uses shared `isMissingIndexError`).
- `functions/src/orders/send_notification.ts`: unreachable `skipBeforeClaim` option/callback (6 lines) and redundant `candidates` alias (1 line).
- `functions/src/auth/verify_staff.ts`: `refundReservedSlot` wrapper (1 line); passes `releaseReservedSlot` directly.
- `test/site/app.test.mjs`, `test/site/feedback.test.mjs`: unused `inlineScriptOf` helpers (8 lines).
- `test/site/audit-fixes.test.mjs`: comment-only test (8 lines) and test-only fake-path source pin (6 lines).
- `test/site/service-worker-cache.test.mjs`, `test/site/audit-fixes-2026-12-12.test.mjs`: exact cache-version pins (3 lines).

## Validation

- `npm --prefix functions run build && npm --prefix functions test` — 411 tests pass.
- `npm --prefix app run build` — 20 pages built.
- `node --test "test/site/*.test.mjs"` — 375 tests pass.
- `npm run ci` — all 22 executed steps passed (site, functions, rules, e2e); the 11 skipped steps are PR-context/up-to-date install steps. GitHub PR checks remain authoritative.
- `git diff --check` — clean.
- Net diff: 277 insertions / 343 deletions across 30 files (source: 44 insertions / 174 deletions, net -130 lines; tests: 170 insertions / 169 deletions, net +1 line including the new regression tests; this evidence file: 63 lines).

## UI proof

The kiosk menu change is behavior-only; initial rendered output is unchanged. Before/after screenshots at 390×844, 768×1024, and 1440×900 were compared with `node tool/png_diff.mjs`:

- 390×844: same
- 768×1024: same
- 1440×900: same

Published evidence images:

- ![kiosk menu 390](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/slop-audit-menu-390.png?raw=true)
- ![kiosk menu 768](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/slop-audit-menu-768.png?raw=true)
- ![kiosk menu 1440](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/slop-audit-menu-1440.png?raw=true)
