# Subagent audit fixes: bugs, performance, reliability — end-to-end validation evidence (2026-12-08)

A read-only audit subagent (branch `t3/bug-perf-reliability-fixes` @ `230a1cc`)
reported 13 findings: 1× P1, 5× P2, 7× P3. Every finding was re-verified
against source in this session before fixing. Items 1–10 and the
verified-total half of 13 are fixed here. Item 13's staff-GCash alert
exclusion, item 11 (source-text assertions), and item 12
(`getActiveOrders` truncation) are deferred with reasons below; 12 is gated
on the already-tracked production composite-index work (REL-01 in
`docs/DEPLOYMENT_STATE.md`).

## Commands run (this session)

- `npm --prefix functions run build` — PASS (tsc).
- `node --test functions/test/telegram_notification.test.js
  functions/test/feedback_notes.test.js` — PASS after one test-clock fix
  (new: staff-fee FOOD TOTAL + rider-line suppression, verifiedTotal payment
  amount, endpoint timeouts vs the Telegram delivery budget, feedback sweep
  time-budget stop).
- `node --test test/site/emulator-ports.test.mjs` — PASS (new: URL-string
  endpoint rewrite, SDK connect-call forms, single-pass guarantee).
- `npm run ci -- --job=site` — PASS (Astro type check, lint, build, site tests).
- `npm run ci` — all 14 executed steps PASS, including Firestore rules
  emulator, derived-views emulator (now covering a Completed order with a
  failed notification claim), and the `e2e` order + staff + fees + nav flows
  in real Chrome against ephemeral emulators. The fees flow now also seeds a
  POS pending idempotency key priced with fees and asserts it survives the
  reload window before the staff role resolves. Skipped: PR-proof step
  (needs PR context; validated separately with
  `node tool/check_pr_proof.mjs --body-file`).
- Screenshots via `tool/screenshot.mjs --serve build/app` for `/` and
  `/kiosk/checkout/` at 390/768/1440; published to the `evidence` branch and
  embedded in the PR. The UI changes are behavioral guards with no intended
  visual change; screenshots confirm the built pages render at the supported
  viewports. Impeccable detector over changed UI: no findings.

## Fixes

- Notification reconciler no longer re-announces Completed orders: the
  candidate filter drops `Completed` alongside `Cancelled`, so a failed
  claim left by a Telegram outage cannot resurrect a "please prepare" alert
  for finished food. Emulator test seeds `rec_completed_claimed` and asserts
  it is never sent and never claimed.
- Telegram delivery timeouts: `onOrderWritten` (45s) and the staff retry
  callable (Cloud Functions default 60s) were shorter than the worst-case
  split delivery send (~86s budget exported as
  `TELEGRAM_DELIVERY_BUDGET_MS`). Both now use 120s, still below the 180s
  claim TTL. A test pins each function's `__endpoint.timeoutSeconds` against
  the budget.
- Kiosk checkout: `restore()` no longer reconciles `pendingCart` before the
  staff role resolves (when fees price as `[]`), which previously wiped a
  POS order's idempotency key and could duplicate a timed-out submit. The
  check runs once `staffResolved` is set (watchStaff, no-stored-user, or
  lookup failure), and `submit()` now resets `loading` in a `finally` so an
  unexpected throw cannot strand the kiosk on a disabled spinner.
- Emulator port rewrite: `rewriteEmulatorPorts` is now a single regex pass
  covering URL strings (`127.0.0.1:5001`) as well as SDK connect-call forms,
  so the storefront note sheet posts to the ephemeral functions port in
  `npm run e2e` builds instead of a dead 5001.
- Delivery alerts: staff fees are carried in `OrderNotificationData`; the
  "FOOD TOTAL" line excludes them, fee lines are listed, and the
  rider-confirms-fee line is suppressed when a delivery-labelled fee exists
  (mirroring the KDS dispatch note). Applies to the reconciler/ALERT retry
  path that re-sends from the current order doc.
- Feedback reconciler: the sweep now stops starting new notes after a 480s
  wall-clock budget (injectable clock), leaving later notes' attempt counts
  untouched for the next sweep instead of dying at the 540s platform timeout.
- Fee sheet is a singleton: a double-tap returns the open sheet's promise
  instead of stacking a second dialog whose save silently wins.
- Lifetime report error state keeps the range chips on screen so staff can
  switch range after a failed fetch.
- Staff-nav screenshot checks now decode the PNG and require plausible size
  plus distinct sampled colors instead of always passing.
- Payment-confirmed alert reports `verifiedTotal` (the food-only amount
  PayMongo actually charges) instead of `totalAmount` including staff fees.

## Deferred, with reasons

- Staff-entered GCash orders still get no payment-confirmed Telegram alert
  (finding 13b). The exclusion is pinned by existing tests and the GCash
  tile is disabled (`PRODUCT.md`); enabling staff GCash alerts belongs with
  the GCash enable/retire decision, not this pass.
- Source-text assertions in site tests (finding 11, vs
  `CODING_STANDARDS.md`): converting them to behavior tests is a larger
  test refactor, not a bug fix for this pass.
- `getActiveOrders` fast-path truncation by document ID (finding 12): the
  real fix is the production-gated `(status, ts)` composite index (REL-01);
  `truncated` is already surfaced to callers.
