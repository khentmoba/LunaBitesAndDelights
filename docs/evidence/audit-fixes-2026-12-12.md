# Evidence — 2026-12-12 audit fixes (#4–#12 code findings)

Subagent audit (same model, max thinking) found 13 items; #1 (indexes) and
#2 (derived-views backfill) were already resolved in production per
`docs/DEPLOYMENT_STATE.md` §8 (2026-12-11 re-verification), and #3
(`STAFF_PIN_PEPPER` provisioning) and #13 (App Check enforcement) remain
owner-gated production actions, intentionally not done here. This PR fixes
the nine code findings (#4–#12).

## What changed

- **#4 Webhook tripwire** (`functions/src/payments/webhook.ts`): ≥20 invalid
  PayMongo signatures within 5 minutes emit one error-level log line naming
  a likely wrong/unprovisioned `PAYMONGO_WEBHOOK_SECRET`; every verdict
  emits the structured `PAYMONGO_WEBHOOK_INVALID_SIGNATURE` metric line.
  401/500 semantics unchanged.
- **#5 GCash cancel trap** (`app/src/pages/kiosk/gcash.astro` +
  `functions/src/payments/verify_payment.ts`): terminal verify codes
  (`invalid-argument`, missing-order `not-found`) allow Back/Cancel;
  `permission-denied`/`unavailable` keep blocking. Server: already-PAID
  short-circuit moved before `requireOrderAccess`, and a lagging PayMongo
  session fetch now maps to `unavailable` instead of terminal `not-found`
  (review-loop round 1, D3).
- **#6 Behavioral tests** (`functions/test/audit_fixes.test.js`,
  `hardening_baseline.test.js`): kill-switch and relaxed-dedupe source-text
  pins converted to driving the compiled `placeOrder` /
  `createCheckoutSession` callables (CODING_STANDARDS.md "behavior over
  regexes").
- **#7 Login-failure bookkeeping** (`functions/src/auth/verify_staff.ts`):
  all five `recordLoginFailure` awaits (PIN login, password login, three
  `updateStaffPin` verdicts) are now log-and-continue, so a Firestore blip
  cannot mask a decided verdict with a 500.
- **#8 Calendar dates** (`functions/src/reporting/manual_report.ts`):
  `resolveManualReportDateLabel` reuses `isValidCalendarDate` (rejects
  e.g. `2026-02-31`).
- **#9 Inactivity retry** (`app/src/kiosk/inactivity.ts`): activity cancels
  a pending modal-busy retry via a dedicated `retryPending` flag without
  disarming the main idle timer on throttled activity (review-loop round
  1, D1; nit D6 flag reset on hide/pagehide).
- **#10 Gitleaks flags** (`.github/workflows/pr-checks.yml`): dropped
  `--no-git` so `--log-opts="${BASE_SHA}..${HEAD_SHA}"` actually scopes the
  scan to the PR diff as documented.
- **#11 ci-local timeout** (`tool/ci-local.mjs`): e2e-step regex widened to
  `e2e(?:\s|$|[;&|])` so `npm run e2e -- order` keeps the 45-minute budget
  while `e2e:staff` keeps the default (word-boundary form caught by CI).
- **#12 Emulator boot retry** (`tool/e2e.mjs`): `emulators:exec` retries
  once (re-running `with-java21` port allocation) on non-zero exit, closing
  the bind-then-close port race between concurrent worktrees.

## Validation

- `npm run ci` (full): **15/15 executed steps PASS** — functions build,
  lint, unit tests; site typecheck, lint, build, tests; rules emulator;
  derived-views emulator; e2e order+staff+fees+nav (real Chrome).
- New/changed tests: webhook invalid-signature tripwire (threshold, reset,
  window expiry); staff-auth `login_attempts`-write-failure guard on both
  login paths + `updateStaffPin` bad-password; manual-report impossible
  dates (`2026-02-31`, non-leap `2026-02-29`, leap `2024-02-29` passes);
  inactivity modal-busy retry cancel + throttle survival; ci-local
  suffixed `e2e -- order` timeout vs `e2e:staff` default; kill-switch
  behavioral (new GCash refused, committed retry dedupes, paid
  `alreadyPaid` before gate); relaxed-dedupe `unavailable` on transaction
  rejection; GCash terminal-code structural pins.
- Review-loop (Muse Ember 1.1, max thinking, fresh reviewer each pass):
  round 1 CHANGES (D1 inactivity disarm, D2 unguarded `recordLoginFailure`
  class, D3 GCash terminal premise) → fixed; round 2 **SHIP** with one nit
  (D6 flag symmetry, applied). D4/D5 triaged ignored (closed).
- Live E2E: `npm run ci` e2e step ran order+staff+fees+nav against
  ephemeral emulators with real Chrome — PASS (48s).
