# Audit fixes — run 2026-12-11 (branch `t3/fix-bugs-performance-reliability-15`)

Source: read-only audit subagent (same model, max thinking) over `app/`, backend,
`firestore.rules`, tooling/CI, pricing/money math, and tests. Verdict: no critical
or high. Two medium (one dormant money race, one tooling gate bug), two low
(test-quality / tooling). All four fixed here. Production-gated items in
`docs/DEPLOYMENT_STATE.md` §8 were left untouched.

## Fixes

1. **[medium][reliability/bug] GCash "Cancel" could mint a duplicate Cash order**
   next to a paid GCash order (`app/src/pages/kiosk/gcash.astro`).
   - `cancel()` cleared the pending handoff and set `gcashCancelled`, which
     checkout's restore turns into a GCash→Cash conversion + `clearPending()`.
     If the shopper had actually paid in the PayMongo tab and tapped Cancel
     before the auto-verify settled (or after it errored transiently), the
     next Cash submit minted a new order while the webhook settled the GCash
     one PAID. Dormant today (GCash tile disabled, server kill switch off);
     live the moment GCash is enabled.
   - Fix: `cancelAfterVerify()` calls `verifyCheckoutPayment` first. Paid →
     receipt path. Unpaid → `proceedToCancel()`. Verify call fails → stay on
     the page with the retry message instead of converting a possibly-paid
     order. No session yet (loading, or checkout creation failed into the
     error state) → plain cancel, so Back/GO BACK always works (review-loop
     R1 caught this escape dead-end in the first cut).
   - This must ship before the owner enables GCash.

2. **[medium][reliability/tooling] `check-prod-config` misread Firestore TTL
   state** (`functions/scripts/check-prod-config.js`).
   - It read `field?.ttl === true`, but the Admin API reports a deployed
     override as `ttlConfig: { state: 'ACTIVE' }`. Every TTL override read
     "not live" forever, so the strict gate could never pass once tightened
     after the H1 index deploy. The sibling drift script had the same fix in
     PR #187; this one was missed.
   - Fix: `isTtlLive()` reads both shapes; unit test pins ACTIVE / CREATING /
     DELETING / boolean / absent.

3. **[low][test-quality] Source-regex behavior pins violated CODING_STANDARDS.md.**
   - Behavior pins became calls into exported helpers: `phonePlaceRateKey`,
     `resolveManualReportDateLabel`, `isMirrorNewerThanEvent` (wired into the
     `onOrderWritten` guard, replacing the inline `prevMs > eventTimeMs`),
     `GLOBAL_PIN_BUDGETS`, `RECONCILE_BATCH_LIMIT`, `DAILY_REPORT_RETRY_COUNT`,
     `SUMMARY_ORDER_FIELDS` (membership/exclusion asserted directly).
   - Pins with no behavior handle stay as annotated structural pins: stale-guard
     order, `itemsCount` persistence, `warnMissingClientIp()` call, trigger
     options (`timeoutSeconds`, `maxInstances`, photo-persist sites), GCash
     client wiring (no behavior harness for the Astro script).
   - Review-loop R2 caught an inverted stale-guard polarity introduced by the
     first wiring (`current < next` used as a skip condition flipped first-write
     and stale-event behavior); fixed to `watermark(existing) > eventTimeMs`
     with all four polarity cases asserted; R3 SHIP.

4. **[low][tooling] Windows `shell:true` quoting only handled spaces/quotes.**
   - `tool/e2e.mjs` (2 sites) and `tool/with-java21.mjs` (1 site) now quote
     cmd metacharacters (`& | < > ^ %`) as well. Triage judged the residual
     `%VAR%`/quote/trailing-backslash forms unreachable (all invocations pass
     fixed literals or `resolve()`d paths; `npm` needs `shell:true` on
     Windows), so no wider rewrite.

## Verification

- Re-checks confirm the audit's clean areas were not re-opened: server
  re-pricing, idempotency/dedupe, webhook HMAC + settlement, orders rules deny,
  KDS listener teardown.
- `npm --prefix functions run build` — clean.
- `npm --prefix functions test` — 364/364 pass.
- `npm --prefix functions run lint` — clean.
- `npm run ci -- --job=site --fast --no-evidence` — Astro check, lint, build,
  storefront tests all pass (4 executed, 5 skipped as expected locally).
- `npm --prefix functions run test:derived` — 8/8 emulator tests pass against
  live emulators (placeOrder → onOrderWritten → kds_orders/dailyStats), which
  exercises the rewired stale guard end to end.
- Review loop: 3 rounds (R1 CHANGES: null-session cancel dead-end, unwired
  helper, dropped pins; R2 CHANGES: inverted stale-guard polarity; R3 SHIP).
  Two R1 nits triaged ignored.
- UI proof: `docs/evidence/gcash-payment-audit-2026-12-11-*.png` and
  `docs/evidence/gcash-receipt-audit-2026-12-11-390.png`, captured in headless
  Chrome against the production build with seeded handoffs. The receipt page
  renders the order slip (the destination of the paid branch). The GCash page
  bounces to checkout because the production kill switch refuses the fake
  order's session; that bounce is the safe path. The verify-first cancel logic
  itself is pinned structurally in `test/site/kiosk.test.mjs`,
  `audit-fixes.test.mjs`, `staff.test.mjs`.

## Not changed

- `firestore.rules` / deploys (owner instruction required).
- GCash enable/retire (owner decision, `DEPLOYMENT_STATE.md` §8).
