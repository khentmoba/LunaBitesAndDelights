# Audit fixes — 2026-12-12 (scheduled max-thinking audit, round after PR #203)

Source: read-only audit subagent (same model, max thinking) over `app/`, `functions/`,
`tool/`, `firestore.rules`. No criticals/highs. Four confirmed findings, all fixed here.
Previously-fixed items (KDS poll stall, PIN no-IP lockout, backfill drift abort, Change
PIN, receipt poll cadence, PR #203 heartbeat/GCash-bounce/fail-closed round) were
spot-checked and not re-reported.

## 1. Medium · E2E order/staff suites exited 0 while pages threw

`tool/parity/order_e2e.mjs` collected `Runtime.exceptionThrown` + `console.error/warning`
into `errors[]` but the verdict only checked `reachedReceipt`/`saved`.
`tool/parity/staff_e2e.mjs` printed `errors` only on the failure path.
Sibling suites (`fees_e2e.mjs`, `staff_nav_check.mjs`) already gate on errors.

Fix: order gates on errors excluding `console.warning` (still recorded in evidence JSON);
staff appends `&& errors.length === 0`.

**Proof (real Chrome, emulator-backed, injected `<script>throw` in built pages):**
- Pre-fix order suite vs throw: `Error: e2e-probe-throw` captured in both runs, exit **0**.
- Fixed order suite vs same page: `FAIL e2e:order`, exit **1**.
- Pre-fix staff suite vs throw on `/staff/`: `errors=1` recorded, exit **0**.
- Fixed staff suite vs same page: `staff e2e failed`, exit **1**.
- Clean pages, fixed suites: order 4.5s PASS, staff 12.3s PASS (full `npm run e2e`:
  all 4 suites PASS, exit 0).

## 2. Low · password login pooled no-IP callers into one shared budget

`functions/src/auth/verify_staff.ts` `verifyPasswordLogin` substituted `'unknown'` for a
missing client IP, so header-dropping traffic shared `staff:pw_ip:unknown` (30/15min) and
one `staff:<user>:unknown` lockout counter. The PIN path already skips the per-IP pair
when no IP is derivable (fixed in PR #202).

Fix: mirror the PIN path — skip `staff:pw_ip` limiter and pass a null rate key to
`checkRateLimit`/`recordLoginFailure`/`clearLoginAttempts` when no IP; the per-account
global failure budget (`PASSWORD_USER_FAIL_MAX`) still applies.

**Proof:** behavioral run of the compiled `verifyStaff` handler with stubbed security/Firestore
modules recording every limiter call:
- No-IP wrong password → calls: only `checkAndRecordWindowFailure staff:pw_user:anna ...`;
  no `staff:pw_ip:*`, no `staff:anna:unknown`.
- With-IP (`203.0.113.7`) wrong password → `staff:pw_ip:203.0.113.7` limiter,
  `checkRateLimit staff:anna:203.0.113.7`, `recordLoginFailure staff:anna:203.0.113.7`
  (unchanged from before).
- Committed regression test `verifyStaff password login without a derivable client IP is
  not locked out shop-wide by the shared bucket` (`functions/test/staff_auth.test.js`,
  mirroring the PIN test): 5 no-IP failures → correct password succeeds, no
  `login_attempts/` writes; with-IP 5 failures → `resource-exhausted`. Verified it
  **fails with the fix reverted** (31 pass / 1 fail) and passes with it (388/388).

## 3. Low · one emulator-reset failure skipped all remaining E2E suites

`tool/e2e.mjs` `runInnerSuites` called `await resetEmulators()` unguarded between suites;
a flaked DELETE (4 retries exhausted) aborted the loop with a raw stack, later suites
never ran, and no summary printed.

Fix: wrap the reset in try/catch — record the next suite as FAIL `(emulator reset failed)`,
increment `failed`, continue the loop.

**Proof:** `--run-inner order staff` with `FIRESTORE_EMULATOR_HOST=127.0.0.1:9` (dead):
order FAIL (46.6s, no emulator), then `FAIL e2e:staff (0s) (emulator reset failed: fetch failed)`,
summary printed (`FAIL order 46.6s / FAIL staff 0s`), exit 1. No stack abort.

## 4. Low · backfill script's `dailyStats` read was the one unbounded read left

`functions/scripts/backfill-derived-views.js` loaded the whole `dailyStats` collection
with `.get()`. Design-capped (~3650 day docs) but nothing enforced the bound.

Fix: page by document ID (`orderBy(FieldPath.documentId()).limit(1000)` + `startAfter`,
same pattern as `fingerprintOrders`), collecting only ids/refs for the stale-day delete pass.
Updated the `audit_fixes.test.js` backfill fakes to the paged query shape.

**Proof:** `npm --prefix functions test` — 387/387 pass (REL-03a/b/d backfill tests included).

## Validation

- `npm run ci` — all 15 executed steps passed (tsc, lint, unit tests, storefront tests,
  rules tests, derived-views emulator tests, E2E order+staff+fees+nav); 10 skipped (local context).
- `npm run e2e` — order/staff/fees/nav all PASS on clean pages.
- `node --check` on all touched scripts — pass.
- No deploy, no `firestore.rules` edits, no production changes.
