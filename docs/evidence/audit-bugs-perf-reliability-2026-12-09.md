# Audit fixes — bugs, performance, reliability (subagent audit, 2026-12-09)

A max-thinking subagent audited the repo read-only (12 findings: 4 P1 prod-gated, 8 P2).
This change fixes every code-only item (#5–#8, #12 below). The prod-gated items are
sequenced deploys, not code edits — listed at the end with their gates. No P0s found.

## Fixed in this change

1. **Delivery checkout validates pin coordinates client-side (#5).** `submitCheckoutOrder`
   only checked the address text; a restored draft with `pinned` but null `lat`/`lng`
   reached `placeOrder`, which rejected it, and the user saw misleading
   "check name/phone/address" copy. Now a delivery submit with missing coordinates
   returns the existing "Please pin your delivery address on the map." message.
   `app/src/kiosk/checkout-submit.ts`.
2. **Staff mutation callables are rate-limited (#6).** `updateMenuOverride`,
   `saveCustomMenuItem`, `deleteCustomMenuItem`, and `updateOrderFees` only checked
   `requireStaff`; a buggy/compromised staff client retry loop could churn Firestore
   writes and cache invalidations unbounded. Each now calls
   `enforceFixedWindowRateLimit` (60 per 5 min, per staff uid) right after
   `requireStaff`, mirroring `triggerManualReport`/`updateStaffPin`.
   `functions/src/menu/overrides.ts`, `functions/src/orders/fees.ts`.
3. **Unpaid-expiry sweep stamps `statusUpdatedAt` (#7).** `expireUnpaidUpdate` set
   only `paymentStatus`/`status`/`cancellationReason`, so the customer tracker
   derived the last-update time from placement time. The patch now includes
   `statusUpdatedAt: FieldValue.serverTimestamp()`, matching every other status
   writer. `functions/src/orders/expire_unpaid.ts`; baseline test updated.
4. **`safeDateLabel` rejects impossible calendar dates (#8).** It was regex-only, so
   `2026-02-31` became its own `dailyStats` bucket outside ranged reports. It now
   calendar-validates (same logic as `isValidCalendarDate` in `lifetime_report.ts`)
   and falls back to `unknown`. `functions/src/reporting/daily_stats.ts`.
5. **Concurrent menu-config retries share one fetch (#12).** After a failed initial
   fetch, each `liveConfigOrRetry` caller started its own `fetchLiveConfig()`. The
   retry promise is now memoized synchronously (`overridesRetry`) and cleared on
   settle, so rapid taps on a flaky connection dedupe to a single fetch.
   `app/src/pages/kiosk/menu.astro`.

## Proof (this session, working tree)

- `npm --prefix functions run build` — tsc clean.
- Compiled-helper check: `safeDateLabel('2026-02-28') → 2026-02-28`,
  `safeDateLabel('2026-02-31') → unknown`, `safeDateLabel('2026-13-45') → unknown`,
  `expireUnpaidUpdate` includes `statusUpdatedAt` + `paymentStatus=PAYMENT_EXPIRED`.
- `npm --prefix app run build` — 19 pages, clean (public build), and again with
  `PUBLIC_FIREBASE_EMULATORS=1` for the e2e suites.
- Emulator e2e against live functions/Firestore/Auth: `npm run e2e:order` PASS
  (incl. delivery-cash receipt with pinned lat/lng),
  `npm run e2e:staff` PASS (login, KDS transitions, dashboard, logout),
  `npm run e2e:fees` PASS (fee sheet + POS receipt). Outputs regenerated in
  `docs/evidence/ts-kiosk-order-e2e.json`, `ts-staff-e2e.json`, `misc-fees-e2e.json`.
- `npm run ci` — all 14 executed steps passed: functions unit tests 283/283,
  storefront tests, Firestore rules tests, derived-views tests, and the combined
  order+staff+fees+nav e2e in real Chrome. (One transient staff-e2e failure on the
  first combined run did not reproduce on rerun or standalone; final run green.)

## Prod-gated — needs explicit instruction + coordinated deploy (not in this change)

- **#1 Legacy `pasugo_*`/`riders` rules still live in production** (`firestore.rules`):
  delete the blocks, deploy rules+indexes, re-run drift checks. (DEPLOYMENT_STATE §8 SEC-02.)
- **#2 App Check enforcement**: add `enforceAppCheck: true` to the five public
  callables only after Console shows zero legitimate token drops; verify with
  `npm run e2e:order`. (SEC-04.)
- **#3 Staff PIN pepper**: provision `STAFF_PIN_PEPPER`, add `defineSecret` bindings
  to `verifyStaff`/`updateStaffPin`, deploy. (PERF-04.)
- **#4 KDS `(status, ts)` composite index** for `kds_orders`, then switch the fast
  path to an ordered active-only query. (REL-01/PERF-01.)
- **#9 `paymentExceptions` composite `(status, lastSeenAt)` + TTL override** — must
  land in the same deploy as the `firestore.indexes.json` edit (drift gate). (REL-02.)
- **#10 Restrict `config/menuOverrides` reads**: make the staff full-doc fetch
  authenticated first, then deny public reads of the full doc (keep `menuPublic`).
- **#11 Oldest-first expiry drain**: deploy `(paymentStatus, timestamp)` index
  first, then add `orderBy('timestamp')` to the sweep. (R-03; can ride the #4/#9 deploy.)

## Verified OK by the audit (no change needed)

Server-side re-pricing and integer-peso money math; deterministic order
idempotency; webhook HMAC + freshness + re-verification; scrypt PIN auth with
anti-enumeration lockouts; derived-view/`stats_events` guards and Telegram claim
TTLs; `esc()`/`textContent` XSS hygiene and CSP; KDS/receipt polling backoff and
listener disposal; PHT date handling; CI/e2e emulator isolation.
