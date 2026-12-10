# Audit fixes — round 8 (2026-12-10)

Follow-up read-only audit (same-model subagent, max thinking) on branch base
`t3/fix-bugs-performance-reliability-8` @ `3d345e3`. Every finding verified
against source before fixing; prod-gated items deferred with rationale below.

## Fixed in code

- **M1 (bug)** `app/src/kiosk/cart.ts`: cart merge identity is now
  `menuItemId + variant` when both lines carry a pin-able custom id, so a
  staff rename between two adds merges into one line (adopting the live
  name/price) instead of minting a duplicate charged twice. Fallback to
  name+variant when no pin-able id. New site test covers rename-merge and
  variant separation.
- **L8 (UX)** `cart.ts`, `fees.ts`: `peso()` groups thousands
  (`Math.trunc(n).toLocaleString('en-PH')`); fee-cap messages now read
  `₱20,000` / `₱50,000`. Site tests updated + new grouping test.
- **L1 (reliability)** `cart.ts`: a blocked/full sessionStorage write now
  warns once per page load via the existing snackbar ("Your order can't be
  saved on this device — it will clear if this page reloads.") instead of
  silently losing persistence.
- **L4 (performance/reliability)** `functions/src/orders/order_status.ts`:
  `getOrderStatus` verifies the 192-bit status token before charging the
  per-IP rate limiter, so invalid-token floods no longer burn limiter
  writes or share the bucket with legitimate 15s receipt polls.
- **L6 (reliability)** `functions/src/feedback/notes.ts`: the feedback
  reconciler cursor now carries an explicit `orderBy(FieldPath.documentId())`
  binding the `startAfter` cursor (mirrors `expire_unpaid.ts`); the
  `FeedbackReconcileQuery` interface gained the `orderBy` overload. Existing
  fake-DB tests updated to the new chain.
- **M6 (performance)** `functions/src/feedback/notes.ts` +
  `firestore.indexes.json`: resolved feedback notes stamp
  `expireAt = now + 180d` (re-open clears it), with the matching
  `customer_feedback` TTL fieldOverride declared. Deploy rides the
  coordinated indexes deploy. The hardening-baseline test now recognizes
  `update` as a TTL-bearing write method, so declared overrides exactly
  cover `expireAt` writes.
- **M5 (reliability)** `functions/scripts/check-firestore-indexes-drift.js`:
  the drift gate now also asserts every declared TTL override is live
  (`diffTtlOverrides`, fail-closed on unreadable field metadata). Unit
  tests added; a declared-suite test pins all eight TTL collections
  including `customer_feedback`.
- **M4 (reliability)** `.github/workflows/firebase-hosting-merge.yml`: after
  the endpoint smoke probes, a metadata-only `check:prod-config -- --strict`
  step asserts the required secrets exist with an enabled version
  (`evaluateSecretManagerHealth` in `check-prod-config.js`, incl.
  `PAYMONGO_WEBHOOK_SECRET`; review D1) plus rules, indexes, TTLs, signing
  IAM, Auth init, referrers — the unsigned webhook probe returns 401
  whether the secret is bound or not, so it could never catch that
  regression. The step is currently warn-only (`continue-on-error`) because
  the H1 indexes/TTL deploy has not landed: `check:indexes-drift` on
  2026-12-10 reports the three new composites and all eight TTLs missing in
  prod (review D2). Remove `continue-on-error` once H1 lands.
- **L5 (reliability)** `app/src/storefront/menu-overrides.js`: terminal
  `.catch(()=>{})` after `.then(patchLd)` so a `patchLd` throw no longer
  surfaces as an unhandled rejection.
- **L2 (security/UX)** `app/src/staff/gate.ts`: first paint waits for the
  IndexedDB hint before drawing the workspace from the mirrored snapshot —
  a snapshot alone no longer paints the staff workspace before token
  verification has a chance to answer.
- **L3 (security/UX)** `app/src/kiosk/handoff.ts`: durable receipt/pending
  TTL trimmed from 24h to 2h, so a shared tablet does not expose the
  previous customer's receipt PII + status token for a full day. (F9
  tab-kill recovery preserved; site test renamed accordingly.)
- **L7 (process)** `docs/ARCHITECTURE.md`: documents that the secret scan
  is CI-only (Linux gitleaks binary) and local `npm run ci -- --job=site`
  prints SKIP — a secret committed locally passes local CI and is caught
  only in the PR.

## Verified clean (no change)

- **M9** kiosk service worker (`app/public/kiosk/kiosk-sw.js:121-146`):
  navigations are already network-first with cache fallback — no change.
- **M10** storefront CSP: `/` and `/menu/` use only external scripts
  (`src="/lite-probe.js"`, bundled modules) plus non-executable inline
  JSON-LD/speculation-rules blocks; the `script-src 'self'` header does not
  block them. No change.

## Deferred (prod/owner-gated — not in this PR)

- **H1** `firebase deploy --only firestore:indexes` (composites + TTLs) and
  its verification. AGENTS.md forbids running `firebase deploy` without
  explicit user instruction; the merge workflow now surfaces indexes/TTLs
  (warn-only `check:prod-config -- --strict` until this lands, then
  tighten) so the undeployed state is loud without half-deploying.
- **M2** Rotate legacy 4-digit staff PINs to 6–8 digits (ops via
  `reset-staff-credentials.js`), then optionally sunset 4-digit acceptance.
  Cannot be done from repo code alone.
- **M3** Run the payment-exception status backfill in apply mode, confirm
  `missingStatusFound: 0`, then delete the bounded missing-status scan in
  `countOpenPaymentExceptions`. Needs prod data access; scan retained until
  verified (it is the population-parity guard documented in D4/D9).
- **M8** Before enabling the GCash UI tile, switch checkout/verify access
  proof from display number + amount to the per-order `statusToken`.
  GCash is currently disabled in the UI; this is a pre-enable gate.
- **M7/PERF-02** Eager whole-bundle cold starts: needs p95 measurement
  first; no `minInstances`/lazy-import change without data.

## Validation (this session)

- `npm --prefix functions run build && lint && test` — 339/339 pass
  (includes new drift-TTL tests, the reconciler orderBy fakes, and the
  secret-manager health assertions incl. malformed-shape cases).
- `npm run ci -- --job=site` — 5 executed steps pass (secret scan + PR-proof
  SKIP locally by design).
- `npm --prefix functions run test:rules` — 12/12 pass.
- `npm --prefix functions run test:derived` — 8/8 pass.
- `npm run e2e` — order/staff/fees/nav all PASS (nav 53/53 checks).
