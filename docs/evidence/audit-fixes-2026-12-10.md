# Audit fixes — run 2026-12-10 (branch `t3/fix-bugs-performance-reliability-9`)

Source: read-only audit subagent (same model, max thinking) over `app/`, `functions/`,
`tool/`, `test/`, Firebase config/rules. Verdict: no P0; 1×P1 + 4×P2. All five fixed
here. Money/auth/pricing/idempotency paths were confirmed hardened (no findings).

## Fixes

1. **[P1][performance] KDS fast path pays a failed query + up-to-2,001 reads per poll
   while the `(status, ts)` composite is undeployed** (`functions/src/orders/kds.ts`)
   - `fetchActiveOrders` now caches the missing-index verdict per Firestore handle
     (`KDS_MISSING_INDEX_CACHE_MS`, 10 min) and skips the doomed ordered attempt
     straight to the unordered fallback while the verdict is fresh. The ordered path
     is retried after the TTL, so a freshly deployed index is picked up on warm
     instances without a restart. Durable fix remains the user-gated
     `firebase deploy --only firestore:indexes` (DEPLOYMENT_STATE.md §8, H1).
   - Test: `KDS missing-index verdict is cached per db…` (functions/test/audit_fixes.test.js)
     — asserts the second call within the TTL issues only the unordered query.

2. **[P2][reliability] GCash kill-switch refusal dead-ended on RETRY CHECKOUT**
   (`app/src/pages/kiosk/gcash.astro`)
   - The stale-order classifier now also matches the kill-switch refusal
     (`GCash payment is not available yet` / `Please pay with cash`): pending is
     cleared and the shopper bounces to checkout, where `normalizeDraft` coerces
     the method to Cash. The placed order dedupes before the kill-switch check, so
     this path is reachable for orders placed while the switch was on.
   - Test: `GCash kill-switch refusal bounces to checkout…` (test/site/kiosk.test.mjs).

3. **[P2][performance] `countOpenPaymentExceptions` re-scanned up to 2,000 docs per report**
   (`functions/src/payments/payment_exceptions.ts`, `paymongo.ts`)
   - The missing-status scan result is memoized per db for 5 minutes
     (`PAYMENT_EXCEPTIONS_COUNT_CACHE_TTL_MS`); `recordPaymentException` and
     `resolveException` invalidate immediately, so a new exception or a resolve is
     reflected on the next count. The exact `status == 'OPEN'` aggregate still runs
     every call — only the wasteful scan is cached.
   - Test: `countOpenPaymentExceptions memoizes the missing-status scan…`
     (functions/test/payment_reconciliation.test.js).

4. **[P2][reliability/tooling] Parity/screenshot scripts killed Chrome without tree-kill on Windows**
   (`tool/parity/cdp.mjs` + 8 call sites)
   - New shared `killChromeTree()`: win32 `taskkill /pid … /T /F`, else process-group
     `SIGKILL`; bounded wait for exit so profile removal no longer races orphans.
     Used by `tool/parity/{order,staff,fees}_e2e.mjs`, `tool/parity/shoot.mjs`,
     `tool/staff_nav_check.mjs`, `tool/staff_nav_probe.mjs`, `tool/perf_probe.mjs`,
     `tool/screenshot.mjs`, and the spawn-retry path in `waitForChromeDebugPort`.
   - Proof: helper run against a live Windows child process resolved in 76 ms with
     the child exited; full CI's real-Chrome E2E steps (order+staff+fees+nav) pass
     through the new kill path.

5. **[P2][bug] Durable-receipt and staff-snapshot TTLs accepted future timestamps forever**
   (`app/src/kiosk/handoff.ts`, `app/src/staff/session.ts`, plus the menu photos
   mirror sibling `app/src/pages/kiosk/menu.astro`)
   - All three now expire entries whose age is implausibly negative (more than 5 minutes
     of future skew, non-finite values included), alongside the existing over-TTL expiry;
     small clock skew still reads. A far-future `at` (clock set back / hand-edited storage)
     no longer keeps a status token, a revoked staffer's snapshot, or stale photos alive
     indefinitely; rejected mirrors are also dropped from storage so they cannot
     resurface if the clock moves.
   - Tests: far-future + small-skew cases added to the existing handoff TTL test
     (test/site/kiosk.test.mjs) and staff snapshot test (test/site/staff.test.mjs).

## Validation (this session)

- `npm --prefix functions run build && npm --prefix functions test` → **349/349 pass**
  (346 baseline + 3 new: KDS cache, count memo, paymongo invalidation wiring).
- `npm run test:site` → **286/286 pass** (includes the new assertions above).
- `node tool/ci-local.mjs` (full) → **all 14 executed steps passed, 10 skipped**
  (honest named skips: linux-only / PR-context steps). Includes emulator rules tests,
  derived-views tests, and the real-Chrome E2E suite.
- `node tool/ci-local.mjs --job=site` → all 5 site steps PASS (Astro type check initially
  caught narrowing regressions in the two TTL guards; fixed and re-verified).
- `killChromeTree` exercised against live Windows child processes: bounded by the
  timeout branch for a slow-exiting child, resolves on the exit event for a fast one.

## Deliberately not changed

- No `firestore.rules` / `storage.rules` / index deploys (user-gated per AGENTS.md);
  the audit found no rule defects. The KDS/index deploy (H1) and the D9 missing-status
  scan retirement remain operator actions tracked in `docs/DEPLOYMENT_STATE.md` §8.
