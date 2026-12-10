# Audit fixes — 2026-12-11 (same-model subagent audit, verified + fixed)

Findings from the read-only audit (bugs / performance / reliability). Verified
in code before fixing; each fix has a red-capable regression test.

## Fixed in code (this PR)

| ID | Finding | Fix | Test seam (red → green) |
| -- | ------- | --- | ----------------------- |
| P2-1 | `scanOrdersForDate` filtered `dateLabel == date`, missing legacy orders whose day derives from `timestamp` (`functions/src/reporting/daily_stats.ts`) | Doc-ID-ordered bounded scan filtered by derived `orderDateLabel` (single source with `contributionOf`); mirrors `lifetime_report.ts` | `hardening_baseline.test.js` — "includes orders whose day must be derived from timestamp" |
| P2-2 | `getOrderStatus` post-token 240/min bucket keyed per IP — ~60 tabs behind one NAT exhaust it (`functions/src/orders/order_status.ts`) | Bucket keyed per hashed order doc (`orderStatusRateKey`); pre-auth IP probe ceiling kept | `order_status.test.js` — "post-token limiter is keyed per order" |
| P2-3 | `requireOrderAccess` accepted the printed display number as proof (`functions/src/payments/paymongo.ts`) | Anonymous proof now: statusToken (constant-time) → idempotency key → display number only for legacy orders without a stored token. Client plumbs token: `PendingPayment.statusToken` → `gcash.astro` start/verify | `payment_reconciliation.test.js` — "order callables require a proof tied to the stored order" |
| P2-4 | PayMongo 401/403 classified transient; webhook 500-retried forever, no record (`functions/src/payments/paymongo.ts`, `webhook.ts`) | New `auth_error` outcome: paid path logs error + writes `paymentExceptions` row, then acks 200 (500 only if that write fails); failed path logs + acks; `isCheckoutSessionReusable` false | `payment_reconciliation.test.js` — 401/403 cases in fetch-detail test |
| P2-5 | Missed-day daily Telegram report unrecoverable; manual resend only covered today (`functions/src/reporting/manual_report.ts`) | `triggerManualReport` accepts optional `dateLabel` (YYYY-MM-DD validated, default today); staff-only + existing rate limit + atomic claim unchanged | `hardening_baseline.test.js` — callable plumbing test |
| P1-3 | Staff session revocation unenforced; demoted staffer kept ~1h access (`functions/src/util/security.ts`) | `requireStaffAsync`: claim check + `verifyIdToken(raw, true)`; revoked/deleted → permission-denied; inconclusive Auth errors warn + proceed on verified claims; no-header test seam falls back to claims. All 15 staff callables migrated. Rules half (`kds_orders`) stays deploy-gated | `staff_revocation.test.js` (6 tests: revoked, deleted, live, inconclusive, seam fallback, helpers) |

## Owner-gated (no code change possible; do not fold into this PR)

- **P1-1** — Deploy declared indexes/TTLs (`firebase deploy --only firestore:indexes`),
  run `functions/scripts/backfill-derived-views.js` (dry-run → `--apply`, confirm
  `stats_meta/dailyStats.backfilledAt`), then
  `functions/scripts/backfill-payment-exception-status.js` until follow-up dry-run
  reports `missingStatusFound: 0`. Verify: `npm --prefix functions run check:indexes-drift`,
  `check:prod-config`, `npm run e2e`, `npm run perf:staff-nav`.
  (Tracked in `docs/DEPLOYMENT_STATE.md` §8 REL-01/R-03/PERF/REL-02/A1/A3.)
- **P1-2** — App Check enforcement stays OFF. Confirm zero legitimate drops in
  Firebase Console, then add `enforceAppCheck: true` to
  `placeOrder`/`createCheckoutSession`/`verifyCheckoutPayment`/
  `sendOrderNotification`/`verifyStaff` and deploy. Verify: `npm run e2e:order`,
  staff sign-in leg of `npm run e2e:staff`, Console token metrics.
  (Tracked in `docs/DEPLOYMENT_STATE.md` §3/§8 SEC-04.)
- **P1-3 rules half** — Add an `auth_time`/revocation guard to `isStaff()` in
  `firestore.rules` and deploy (`firebase deploy --only firestore:rules`) so the
  `kds_orders` live listener also rejects revoked tokens. Until then a revoked
  tablet keeps KDS read access until token expiry; every staff callable now
  rejects immediately. Verify: `npm --prefix functions run test:rules` (add a
  revoked-token case when landing), `check:rules-drift` after deploy.
- **P2-6** — Converting source-regex regression tests to behavior tests is a
  separate medium, test-only effort; declined for this run (would balloon the
  PR ahead of the correctness fixes). Structural scans stay; behavior regexes
  in `test/site/*` and `functions/test/*` remain a known false-confidence risk.

## Verification (this session)

- `npm --prefix functions test` — 358 pass / 0 fail (was 351 pass before; +7 new assertions/files).
- Red-first: the four new/updated assertions failed before the fixes
  (`orderStatusRateKey` missing, display-number proof accepted, 401 → transient,
  derived-day order excluded) and pass after.
- Full gate: `npm run ci`, then `npm run e2e` (order/staff/fees/nav emulator legs),
  recorded in the PR Evidence section.
