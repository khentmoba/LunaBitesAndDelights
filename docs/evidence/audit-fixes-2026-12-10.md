# Audit fixes — verified money, cart sync, menu fetch, backlog visibility (2026-12-10)

A same-model (Muse Ember 1.1, max thinking) read-only audit of the repo
found six code-fixable issues. This change fixes all six. The remaining
production-gated items (composite index deploys, `config/menuPublic` seed,
alert rules) are documented in `docs/DEPLOYMENT_STATE.md` section 8 and
need explicit owner instruction plus a coordinated deploy.

## Findings fixed

- **B1 (bug):** a verified GCash payment that could not attach to an order
  could vanish. The webhook and `settleVerifiedPaidSession` swallowed a
  failed `paymentExceptions` write and still acked PayMongo with 200, so
  PayMongo stopped redelivering and no reconciliation record existed.
  `settlement.ts` now surfaces `exceptionPersistFailed` on the outcome
  instead of swallowing the failure; the webhook answers 500 in that case
  (the writer is idempotent by session-derived doc id, so the retry is
  safe). The unattachable-session branch in `webhook.ts` gets the same
  treatment directly. The verify callable and checkout reuse keep the
  log-and-continue behavior, since their clients retry and re-record.
  Proof: `functions/test/payment_reconciliation.test.js` — new webhook
  test (500 + `Retry` on a failing write), settlement flag tests on all
  three exception branches, and the clean-write path still reports `false`.
- **B2 (bug):** a stored GCash checkout draft with no in-flight payment
  restored as GCash and reached checkout through the disabled "coming
  soon" tile. `normalizeDraft` tested the raw `pendingDocId` while the
  output field was validated, so a numeric or oversized id kept GCash with
  `pendingDocId: null`. The validated (trimmed) id is now computed once
  and used for both the guard and the output. GCash survives only with a
  real pending order or the cancellation flag, preserving the idempotency
  key for confirmed in-flight payments.
  Proof: `test/site/kiosk.test.mjs` — numeric, oversize, and
  whitespace-only pending ids all coerce to Cash.
- **B3/D2/D7 (bug):** multi-select cart lines that the server rejects as
  `Invalid variant` wiped the whole cart at checkout. Sync now mirrors
  `validateAndPriceItems` exactly: unfiltered trimmed parts, no empty
  segments, distinct labels, at most `maxSelect`, all labels known. A
  missing `maxSelect` defaults to 1 (the server catalog default) instead
  of unlimited.
  Proof: `test/site/menu-overrides.test.mjs` — trailing-comma,
  leading-comma, empty-segment, duplicate, over-max, and no-`maxSelect`
  fixtures drop the line; well-formed lines still reprice.
- **P1 (performance):** the kiosk menu page downloaded the full ~900 KB
  menu doc (base64 photos) on every load even when no photo bytes were
  needed. `fetchLiveConfig` now starts the full fetch only when the slim
  doc shows a custom photo this device lacks, mirroring the staff menu
  manager. A fresh photo mirror makes the fetch a no-op for paint.
  Verification: the menu page renders identically at 390px (screenshot
  below, published to the `evidence` branch); typecheck, build, and site
  tests pass.
- **R1 (reliability):** best-effort staff writes swallowed errors
  silently (`lastLoginAt` stamps, login-attempt clears, rate-limit budget
  clears, slot refunds). They stay non-fatal but now log, so a Firestore
  degradation window is visible instead of surfacing as confusing lockouts.
- **R2/D3/D4/D8/D10/D11 (observability):** the daily sales report now
  surfaces the OPEN payment-exception backlog. `countOpenPaymentExceptions`
  counts the same population on both paths (indexed aggregate plus
  missing-status rows from the writer's read-failure path), propagates the
  capped flag, and probes one extra doc at the scan cap so an exact-cap
  scan stays uncapped while a truncated one reads "at least N" or "check
  incomplete", never a clean queue. Both the aggregator and the quiet-day
  null-report path carry the line.
  Proof: `functions/test/payment_reconciliation.test.js` (flagged/capped/
  exact-cap cases) and `functions/test/hardening_baseline.test.js`
  (quiet-day "at least" line).

## Review loop

Three rounds, same model at max thinking, fresh reviewers. Round 1:
CHANGES (D1 blocker, D2/D3 should, D4–D6 nits) → all fixed, D6 ignored
after triage. Round 2: CHANGES (D7 blocker on the `maxSelect` default,
D8 carried-over nit) → fixed, D9 ignored after triage. Round 3
(diff-only): SHIP, with two nits (D10 coverage, D11 exact-cap shortcut)
fixed before filing. Final ledger: no open blocker or should.

## Validation

- `npm run ci -- --verbose` — all 14 executed steps pass (site
  typecheck/lint/build/tests, functions build/test/lint, Firestore rules
  and derived-views emulator tests, E2E order/staff/fees/nav 53/53 in
  real Chrome). Skipped: gitleaks (Linux-only, runs in CI).
- `npm test` (functions): 323/323.
- Menu screenshot at 390px verified by eye (see PR evidence image):
  the page renders identically with the deferred full-doc fetch.

## Not done (production-gated)

- Deploy `firestore:indexes` (KDS status/ts, paymentExceptions
  status/lastSeenAt, unpaid-expiry orderBy, TTL overrides) — `docs/DEPLOYMENT_STATE.md`
  section 8 (REL-01, PERF, R-03, REL-02). The code already degrades
  gracefully without them.
- Seed `config/menuPublic` so fresh deploys skip the 404 + full-doc
  fallback (P3, ops only, no code change).
- Cloud Monitoring alert for a sustained OPEN backlog (R2 remainder;
  the daily report now surfaces the count, so this is a paging gap, not
  a visibility gap).
