# Audit fixes (same-model subagent audit) — end-to-end validation evidence (2026-12-08)

A same-model subagent at max thinking audited `e26f882` and reported 11
findings (2× P2, 9× P3, no P0/P1). All 11 are fixed in this PR. Production-gated
items were deliberately not deployed from a code-only PR: the
`paymentExceptions` TTL `fieldOverrides` deploy is recorded as REL-02 in
`docs/DEPLOYMENT_STATE.md` §8 (code now writes `expireAt`; the indexes deploy
must be coordinated so the drift gate stays green).

## Commands run (this session, branch `t3/bug-audit-perf-reliability-fixes`)

- `npm --prefix functions run build` — PASS (tsc).
- Targeted suites: `node --test functions/test/audit_fixes.test.js
  functions/test/staff_auth.test.js functions/test/feedback_notes.test.js`
  — 44 pass, 0 fail (new: `fetchAllStaffAccountDocs` paging past 50,
  feedback Telegram reconciliation bounds, `paymentExceptions` expireAt,
  backfill mid-scan change abort).
- Targeted site tests: `fetchMenuConfig` single-flight, Menu Manager
  dirty-price survival + mid-save form-generation guard, router mount-throw
  retry + stale-load `location.assign` guard, `syncTelegramBusy` glyph swap,
  notes "Not delivered to Telegram" badge — all PASS.
- `npm run ci` — all 14 executed steps PASS, including Firestore rules
  emulator, derived-views emulator (exercises the guarded backfill against
  the live emulator), and `e2e` order + staff flows in real Chrome.
  Skipped: PR-proof step (needs PR context; validated separately with
  `node tool/check_pr_proof.mjs --body-file`).
- Screenshots via `tool/screenshot.mjs --serve build/app` at 390/1440 for
  `/`, `/kiosk/checkout/`, `/staff/`; published to the `evidence` branch
  (@ce35eaf) and embedded in the PR. Impeccable detector over changed UI:
  one pre-existing advisory in `app/src/staff/staff.css` (busy stripe,
  untouched), no new findings.

## Behaviour pinned by tests

- Menu Manager: an unsaved typed price (and its Save button/focus) survives
  a full-list re-render triggered by another item's mutation or a background
  refresh; dirty state clears only when that row's own save succeeds.
- Menu Manager editor: both close affordances disable while a save is in
  flight, and a save completing after a new form was opened no longer closes
  or mislabels the new form (form-generation guard).
- Staff router: a screen whose `mount` throws leaves `screen = null` and
  renders an error state with RETRY that remounts; a stale chunk-load
  failure no longer `location.assign`s over a newer navigation.
- Checkout: a staff-role change deferred during submit is consumed for
  every outcome (including `invalid`), not only cart-refresh/retry.
- `fetchMenuConfig`: overlapping cache-using callers share one in-flight
  fetch; only the latest-started response may write the 60s cache.
- Dashboard: `syncTelegramBusy` restores the telegram glyph (and hourglass
  while busy) instead of leaving the hourglass stuck after the send.
- Staff PIN: login and PIN-conflict scans page `staff_accounts` by document
  ID (bounded at 500) instead of silently truncating at 50.
- Feedback: undelivered notes are retried by a bounded scheduled sweep
  (`reconcileFeedbackTelegram`, attempt-capped, min-age gated) and flagged
  "Not delivered to Telegram" in the staff Notes screen.
- `paymentExceptions`: every sighting stamps `expireAt` (+180d, refreshed on
  redelivery); TTL deletion itself is the prod-gated REL-02 deploy.
- Backfill: `--apply` re-fingerprints the orders set (count + id/updateTime
  hash) before writing and aborts, writing nothing, if any order changed
  during the scan.

Review loop (Hy4 Flash Free via OpenCode, high; 2 rounds): round 1 found a
stale async save could still paint its error banner on a freshly opened
Menu Manager form (fixed by gating both `formError` writes on the form
generation, with a new failure-path test) and that the new feedback sweep
lacked the sibling reconciler's `maxInstances: 1`/`timeoutSeconds: 540`
(fixed). Two further nits were triaged as ignorable (mid-save disabled form
state self-corrects; retry-window starvation needs ~50 permanently capped
notes and a query-time fix needs the out-of-scope composite index deploy).
Round 2 verdict: SHIP.

Implemented without a dedicated test: the checkout deferred-staff-sync
consumption (#4) — the checkout page script is inline Astro with no harness
seam; the change is a 6-line branch-order move covered by the order E2E in
CI loading the built checkout page.
