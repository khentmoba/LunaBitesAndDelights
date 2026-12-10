# Audit fixes validation (2026-12-10)

End-to-end validation evidence for the backend/API changes in this PR.
Each item was exercised against ephemeral Firebase emulators (no production
data) unless noted as unit-tested.

## Commands run

| Command | Result |
| --- | --- |
| `npm run ci -- --job=site --fast` | PASS: 4 executed steps (Astro type check, lint, build, storefront tests). 5 skipped (fast mode / PR-context). |
| `npm --prefix functions test` | PASS: 344/344 tests, 0 fail. Includes new `revoke_staff_session_script.test.js` (4 tests) and the `order_status` probe-limiter test. |
| `npm --prefix functions run lint` | PASS: eslint clean. |
| `npm run e2e:order` (ephemeral emulators, `PUBLIC_FIREBASE_EMULATORS=1` build) | PASS: script exited 0. Covers kiosk order placement to receipt against emulators. |
| `npm run e2e:staff` (ephemeral emulators) | PASS: script exited 0. Covers staff login, KDS, dashboard/analytics, payments, logout. |

## What each change was verified against

- **B1 prerender receipt wipe (app):** speculation rules no longer list
  `/kiosk/` on either storefront page, and the splash receipt clear is
  guarded by `document.prerendering`. Verified by site CI (type check +
  build + storefront tests) and `e2e:order` (receipt reached and rendered).
  Chrome prerender execution itself was not manually reproduced; the guard
  plus rule removal close both paths.
- **A4 snapshot expiry (app):** `cachedStaff()` behavior tests cover fresh,
  legacy (no `at`), and past-TTL snapshots; the offline-defer paint test
  seeds the new envelope. `e2e:staff` confirms login/logout flows.
- **A6 pre-auth limiter (functions):** `probeRateKey` unit test pins the
  bucket key and 600/min ceiling. The callable now charges the probe bucket
  before any order read; `e2e:order` confirms legitimate receipt polling
  still succeeds against the emulator.
- **A2 count-once (functions):** `aggregateDailySales` counts OPEN payment
  exceptions only after a report body is confirmed; the scheduled daily
  report counts once on the zero-order path. Covered by the functions
  suite (daily report / payment reconciliation tests) and `e2e:staff`
  (dashboard + payments flows).
- **A5 revocation script (functions/scripts):** unit tests cover username→UID
  mapping, non-staff refusal, dry-run no-op, and single revoke call with a
  fake Auth object. No production revocation was run.
- **A9 SW CACHE discipline, C a11y nits, A8 test batch (app):** site CI
  green; `e2e:staff` renders the KDS board with the new labels/panels.

## Owner-gated (not executed here)

- Derived-views backfill and payment-exception status backfill in
  production (see `docs/DEPLOYMENT_STATE.md` §8).
- H1 index deploy, then the client KDS status filter.
- App Check enforcement, PIN pepper binding, GCash enable/retire.
