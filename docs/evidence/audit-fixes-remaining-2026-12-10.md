# Audit fixes (remaining findings) — 2026-12-10

Same-model max-thinking subagent audit, then fixes. PR #156 already landed
F5 (daily-report delivered-chats fallback) and several items from its own
sweep; this change closes the remaining code-only findings from the audit.
Production-gated items (SEC-02 Pasugo/Riders rules removal, SEC-04 App Check
enforcement, REL-01/PERF-01 KDS composite index, R-03 paymentExceptions TTL,
PERF-02 cold-start measurement) are out of scope and still need owner/deploy
coordination — see docs/DEPLOYMENT_STATE.md. F7 (source-regex test migration)
is incremental; this change adds behavior tests instead of new source-regex
assertions.

## Fixes

- **F3 — Staff PIN minimum for new PINs** (`functions/src/auth/verify_staff.ts`):
  `updateStaffPin` now requires 6–8 digits (`NEW_PIN_RE`); PIN login still
  accepts legacy 4–8 digit PINs (`PIN_RE`) so nobody is locked out.
- **F6 — No staff UID in public menu config** (`functions/src/menu/overrides.ts`):
  all three menu mutations stop writing `updatedBy` into `config/menuOverrides`
  and `config/menuPublic`. The callable return value and log line keep it.
  `tx.set` replaces the doc, so the next mutation cleans production docs.
- **F4 — Timeout headroom** (`functions/src/orders/kds.ts`,
  `functions/src/reporting/lifetime_report.ts`, `functions/src/reporting/analytics.ts`,
  `app/src/staff/notes.ts`): `timeoutSeconds: 120` on `getActiveOrders`,
  `getLifetimeSalesReport`, `getSalesAnalytics` so the server outlives the
  60s client deadline; notes list calls `getCustomerFeedback` with
  `timeoutSecs: 60`.
- **F11 — Cart/draft cleared on session expiry** (`app/src/staff/gate.ts`):
  `leaveScreen` clears the POS cart and the `luna.checkout`/`luna.pending`
  handoff alongside staff caches, covering the forced-expiry path the manual
  sign-out buttons miss.
- **F10 — Slim-first Menu Manager load** (`app/src/staff/menu-manager.ts`):
  loads the slim public config first; fetches the full doc (base64 photos)
  only when a custom item has a photo this device lacks, then merges. Mirrors
  the storefront `fetchLiveConfig` pattern in `app/src/pages/kiosk/menu.astro`.
- **F12 — Local CI e2e timeout** (`tool/ci-local.mjs`): the `npm run e2e`
  step gets a 45-minute budget locally instead of the 10-minute default
  (explicit `--timeout-ms`/env still wins verbatim, including `0`).
- **F14 — gitleaks checksum** (`.github/workflows/pr-checks.yml`): the
  tarball is downloaded to a file, verified against a pinned SHA-256
  (`79a3ab57…` for gitleaks 8.30.0 linux_x64, confirmed by downloading the
  release asset and hashing it), then extracted.

## Tests

- `functions/test/staff_auth.test.js`: new case — 4/5-digit, non-numeric and
  9-digit new PINs rejected with `invalid-argument`; 6- and 8-digit accepted.
  The existing fixed-window rate-limit case moved to 6-digit PINs.
- `functions/test/menu_overrides.test.js`: new case — all three mutations
  write docs without `updatedBy` (including clearing a legacy `updatedBy`).
- `test/site/staff.test.mjs`: new case — gate expiry clears cart + draft +
  pending handoff; mounting the gate does not clear an in-progress cart.
- `test/site/ci-local.test.mjs`: new case for `stepTimeoutMs` selection.

## Verification (this change)

- `npm --prefix functions test` — 274 pass (PIN-length, legacy-PIN-login,
  menu-doc `updatedBy`, and F4 timeout pinning cases included).
- `npm --prefix app run build` + `node --test "test/site/*.test.mjs"` —
  all site suites pass, including the F11 gate-expiry case, the F12
  ci-local timeout case, and two new F10 menu-manager cases (slim-first
  photo merge; slim-404/full-doc-failure surfaces an error and does not
  cache an empty catalog).
- `npm --prefix functions run lint`, `npm --prefix app run lint`,
  `npm --prefix app run check` — 0 errors.
- `npm run ci` — all 14 executed steps pass: TypeScript builds, lint,
  function unit tests, storefront tests, Firestore rules emulator suite,
  derived-views emulator suite, emulator-backed real-Chrome order/staff/
  fees/nav E2E suites. Gitleaks and PR-proof steps are CI-only.

Review round (fresh max-thinking reader) requested changes on the first
pass: pass `throwOnError` through the slim-first load so a failing full-doc
fallback throws instead of silently caching an empty catalog, add the F10
tests and a real legacy-PIN-login assertion, clear `RECEIPT` on expiry too,
and pin the F4 timeouts. All addressed above; re-verified with a second
max-thinking review before merge.

No `firebase deploy`, no `firestore.rules` edit in this change.
