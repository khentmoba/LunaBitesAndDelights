# Evidence — 2026-12-13 round-2 audit fixes (M1/M3/L1–L6)

Scheduled-task audit (one Muse Ember 1.1 subagent at max thinking, read-only)
reported Critical 0 · High 2 · Medium 3 · Low 6. The two Highs and M2 are
owner-gated production changes already tracked in `docs/DEPLOYMENT_STATE.md`
§3/§8 (App Check enforcement, rules-level revocation, PIN pepper) and were
**not** touched. Everything code-fixable was verified in the source by the
parent agent and fixed here.

## What changed

- **M1 Fail-closed revocation on every staff mutation/privilege path.**
  `placeOrder` (POS PAID + fees), `createCheckoutSession` (rate-limit
  exemption + proof bypass), `verifyCheckoutPayment` (proof bypass),
  `updateOrderStatus`, `updateFeedbackStatus`, `submitFeedback`,
  `resolvePaymentException`, `triggerManualReport`, and
  `sendOrderNotification` now pass `{ failClosedOnInconclusive: true }` to
  `verifySessionNotRevoked`/`requireStaffAsync` — the same posture fees,
  menu overrides, and PIN rotation already had. Reads stay fail-open, so an
  Auth outage never locks the shop out of its own board. An emulator
  carve-out (`isEmulatorEnvironment()` in `functions/src/util/security.ts`)
  keeps local emulator E2E working: under an emulator the revocation
  re-check cannot validate unsigned tokens at all, and production sets no
  emulator env. Regression test: `functions/test/staff_revocation.test.js`
  (every mutation rejects `unavailable` on an Auth blip; reads and
  anonymous callers unaffected).
- **M3 Zero-write order-status polling.** Token-valid `getOrderStatus`
  polls no longer pay a per-poll rate-limit write transaction (they arrive
  every 15s per tab; a busy lunch rush multiplied Firestore writes
  linearly). Token-invalid probes still pay the write-charged probe
  limiter. Review (D2) caught that the first version's read-only check
  against the never-charged per-order bucket could never fire — removed;
  the valid path now makes zero limiter calls, asserted with a throwing
  tripwire in `functions/test/order_status.test.js`. Real bounds:
  192-bit token possession + function concurrency.
- **L1 PAID proof gate.** `verifyCheckoutPayment` now runs
  `requireOrderAccess` before the already-PAID short-circuit: a bare
  doc-id holder can no longer learn PAID status. The GCash page sends its
  handoff proof (statusToken when carried) on every poll, so paid
  customers are unaffected in the common case; documented trade-off in
  code (a PAID order whose handoff lost its token reads as
  permission-denied and falls into the cancel flow; the order stays PAID
  server-side). Legacy token-less orders keep the display-number fallback
  inside `requireOrderAccess`. Regression test in
  `functions/test/payment_reconciliation.test.js`.
- **L2 Throttled webhook invalid-signature logging.**
  `recordInvalidSignatureVerdict` emits its per-verdict warn at most
  once/min/instance; the counter and ≥20-in-5-min threshold error are
  unchanged, and the duplicate per-delivery warn in `paymongoWebhook` was
  dropped. 401 semantics unchanged.
- **L3 Storefront slim-cache TTL 120s → 60s** (`home-overrides.js`,
  `menu-overrides.js`), matching the kiosk cache so staff price/stock
  overrides land within a minute on marketing surfaces.
- **L4 Structured wrong-password error.** `updateStaffPin` now throws
  `failed-precondition` (not `permission-denied`) for a wrong current
  password; the staff client matches by code (`signedInCodes`,
  consumed above the auth gate per review D5) instead of message prose,
  so a server copy edit can no longer turn a typo into a full logout.
- **L5 Dashboard peso grouping.** KPI tiles and recent-order totals use
  the existing `pesoText` helper (e.g. ₱24,750), matching DESIGN.md.
- **L6 Local CI skip banner.** `npm run ci` prints
  `⚠ NOT A FULL GATE — N step(s) skipped …` on an exit-0 run that skipped
  non-install (PR-context/--fast) steps, so a local pass cannot read as a
  full gate. Fired correctly on the final full run (2 PR-context skips).

## Validation

- `npm run ci` (full, final head): **15/15 executed steps PASS** — functions
  build/lint/unit (395/395), site typecheck/lint/build/tests (341/341),
  rules emulator (12/12), derived-views emulator (9/9), e2e
  order+staff+fees+nav in real Chrome.
- Targeted suites after review fixes: staff_revocation + order_status +
  payment_reconciliation + feedback_notes all PASS; new M1/L1 regression
  tests fail without the fixes (503 `unavailable` / disclosed PAID verified
  against the pre-fix behavior in the failing-first runs).
- Dashboard pixel proof (emulator build, staff login verified end-to-end,
  seeded ₱24,750 order): KPI tiles and recent-order total render
  `₱24,750` at 320/390/768/1440. Shots published to the `evidence` branch
  and embedded in the PR body.
- `check_pr_proof` + secret scan run before push (see PR).

## Review loop

3 rounds (budget 3; no extension needed — ended SHIP round 3, diff-only).
Round 1 (CHANGES): D1 blocker — `submitFeedback` missed by the M1 sweep
(fixed + test); D2 should — dead read-only limiter check against a
never-charged bucket (fixed by deletion + tripwire test); D3 nit —
overstated L1 guarantee comment (ignored per triage: accepted trade-off;
comment softened anyway). Round 2 (SHIP): D4 nit — stale cost-shape comment
citing the removed constant (fixed); D5 nit — `signedInCodes` vestigial
behind the `isAuthCode` gate (fixed: consumed above the gate, codes before
messages, both-present precedence tested). Round 3 (SHIP, diff-only):
confirmed D4 resolved; D5 sole-caller behavior correct — the remaining
consumption nit was fixed directly (short-circuit above the gate) with
regression coverage. No step-back needed.
