# Evidence — Audit fixes (bugs / performance / reliability)

Source: read-only audit subagent report (13 findings) against this checkout.
Disposition per finding below. All commands run on this branch before the PR.

## Fixed in this PR

2. **Menu Manager refresh stranded disabled** — `app/src/staff/menu-manager.ts`:
   load sequence (`loadSeq`) separated from mutation invalidation (`fetchSeq`);
   a load gone stale via a mutation now clears `loading`/`refreshing` and
   re-renders when it is still the latest load.
3. **No real-browser E2E gate; deploy smoke one endpoint; no deploy concurrency**
   — `.github/workflows/pr-checks.yml` gains an `e2e` job
   (`npm run e2e -- order staff`, Java 21 + Chrome); parity/nav/perf scripts
   resolve Chrome via `--chrome`/`CHROME_PATH`/platform default and pass
   `--no-sandbox --disable-dev-shm-usage` for Linux CI;
   `tool/ci-local.mjs` runs the e2e job last, alone, after the parallel
   lanes settle, so local `npm run ci` cannot race its builds against the
   `site` build's shared `app/` intermediates (or `functions/lib` writes).
   `.github/workflows/firebase-hosting-merge.yml` gains
   `concurrency: { group: deploy-main, cancel-in-progress: false }` and a
   `placeOrder` empty-payload smoke (HTTP 400 invalid-argument before any
   order write) alongside `getOrderStatus`.
4. **Client timeouts shorter than server Telegram worst case; duplicate notes**
   — `submitFeedback` clients (kiosk receipt + storefront) send a
   per-submission `idempotencyKey` (reused on retry of the unchanged note,
   regenerated when the payload changes) and wait 45s; the server
   (`functions/src/feedback/notes.ts`) dedupes on the key's SHA-256 document
   ID with a payload fingerprint, checked before the rate-limit charge.
   Manual report client timeout 30s → 45s (`app/src/staff/nav.ts`);
   GCash create/verify client timeouts → 30s (`gcash.astro`).
5. **Staff password lockout by anyone** — per-account failure budget across
   IPs raised 20 → 100 / 15 min (`functions/src/auth/verify_staff.ts`), with
   the per-IP+user 5-fail lockout and 30/15min per-IP window unchanged.
   `functions/test/staff_auth.test.js` updated to the new budget.
6. **Dashboard Recent Orders showed Cancelled orders unbadged** —
   `orderTile` now renders a `Cancelled` pill (`app/src/staff/dashboard.ts`,
   `reports.css`). Screenshot below (emulator staff flow seeded with a
   cancelled order; stats still exclude it: ₱263 / 1 order).
7. **Staff screen cache had no TTL** — `app/src/staff/cache.ts` entries now
   carry a write timestamp (default 5 min paint window; KDS board 6h);
   stale and pre-TTL legacy entries are dropped, never painted as live.
   Dashboard/analytics cache keys are date-scoped (`phtDateLabel()`).
8. **Receipt inactivity reset destroyed the receipt when backgrounded** —
   receipt page now uses `watchInactivity(undefined, { pauseWhenHidden: true })`,
   mirroring GCash.
9. **`getOrderStatus` ignored ISO-string `paidAt`** — `timestampToMs` also
   parses strings (and `Date`), so just-paid GCash orders show the paid time.
11. (observability half) **Reconciler logged nothing on idle runs** — the
    scheduled handler now logs the orders/payments summary every run.
12. **Checkout lease cleared unconditionally on error** —
    `releaseCheckoutCreationLease` clears `checkoutCreatingAt` only when it
    still equals the caller's claim timestamp.
13. **`verifyCheckoutPayment` returned PAID before session match** — the
    session-belongs-to-order check now runs before the PAID early return.

## Deferred deliberately (not code-only fixes)

1. **SEC-02 legacy `pasugo_*`/`riders` rules** — production-gated per
   `docs/DEPLOYMENT_STATE.md` §4/§8: deleting the rule blocks and indexes
   needs an explicit owner instruction plus a coordinated
   `firebase deploy --only firestore:rules,firestore:indexes`. Editing
   `firestore.rules` in this PR without that deploy would just turn the
   rules-drift gate red. Left for the coordinated SEC-02 change.
10. **Feedback `count()` aggregations per notes fetch** — billing impact is
    unconfirmed and staff-only volume is low; a counters document needs a
    backfill/migration to stay correct for legacy notes. Revisit with
    Firestore usage metrics rather than guessing.
11. (durable half) **Reconciler full scans** — switching to
    `where('telegramSent','==',false)` queries needs the mirror flags written
    on every delivery path plus a backfill for legacy orders and the
    `(status, ts)` composite index rollout (REL-01, production-gated).
    Logging (above) makes the cost visible meanwhile.
- Already-tracked production-gated items unchanged: SEC-04 (App Check
  enforcement), REL-01/PERF-01 (composite index), PERF-02 (eager imports),
  PERF-08 (`minInstances`), PIN pepper provisioning, GCash enable/retire
  decision, menu-cache windows, PERF-05 (lifetime report caps).

## Verification (this branch)

- `npm --prefix functions run build` — pass.
- `npm --prefix functions test` — 232 pass (incl. new ISO `paidAt`,
  idempotency-key/fingerprint, lease-release, feedback-dedupe and
  verify-payment session-match tests; staff budget test updated).
- `npm --prefix app run check` — 0 errors (3 pre-existing hints).
- `npm --prefix app run lint`, `npm --prefix functions run lint` — pass.
- `npm --prefix app run build` — pass (19 pages).
- `npm run test:site` — 195 pass (incl. cache-TTL expiry, Cancelled-tile
  badge, and Menu Manager stale-load regression tests — the latter verified
  to fail on the pre-fix code; CI job-list and GCash regex expectations
  updated for the new e2e job and 30s timeout argument).
- `npm run e2e -- order staff` — PASS (order 8.4s, staff 12.4s, emulator +
  real headless Chrome). The screenshot run additionally seeded a cancelled
  order: dashboard recent list showed `LU-E2E-002` with the Cancelled badge
  at 1440px and 390px while Today’s Sales stayed ₱263 / 1 order.

## Screenshots

![Dashboard Cancelled badge 1440px](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/ts-staff-e2e-dashboard-cancelled-1440.png?raw=true)
![Dashboard Cancelled badge 390px](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/ts-staff-e2e-dashboard-cancelled-390.png?raw=true)
