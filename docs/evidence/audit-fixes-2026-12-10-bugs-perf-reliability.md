# Audit fixes — bugs, performance, reliability (2026-12-10)

Fixes for the ten findings from the 2026-12-10 read-only audit, plus the
review-loop hardening rounds that followed (D1–D11). Branch
`t3/audit-fixes-bugs-perf-reliability-2026-12-10`, base `843f34f`
(PR #173 merge).

## P2 reliability

1. **Auth success-refund ratchet** (`functions/src/util/security.ts`,
   `functions/src/auth/verify_staff.ts`): `releaseWindowSlotIfCurrent` no
   longer refuses refunds above count 5. Each login reserves exactly one
   slot, so a success refunds only its own slot; the old ceiling made every
   success after 5 failures net +1 and burn the team's 15-minute PIN budget.
2. **Unpaid-order sweep cursor** (`functions/src/orders/expire_unpaid.ts`):
   the cursor now persists only when the sweep stops on the page cap after
   a full page, wraps (deletes the cursor) when a resumed segment ends on a
   partial page, and still wraps on an empty page. The tail segment no
   longer rescans forever while earlier ID ranges starve.
3. **Staff router mount recovery** (`app/src/staff/router.ts`): the one-shot
   chunk-reload marker clears only after a successful mount, and a throwing
   mount drops the cached module so RETRY re-imports instead of re-throwing
   forever. The full-reload recovery is reachable for mount failures again.

## P3 reliability / perf / bug

4. **Legacy hash upgrades are compare-and-swap**
   (`functions/src/auth/verify_staff.ts`): PIN and password upgrades re-read
   inside a transaction and write only when the stored hash still equals
   the verified one; the PIN backfill guards on the proven hash, and
   `updateStaffPin`'s legacy password upgrade is gated in-transaction.
   Concurrent rotations are never overwritten, and `pinHash`/
   `pinFingerprint` cannot desync.
5. **Session bind retries indefinitely at the capped delay**
   (`app/src/staff/session.ts`): after the 2s/5s/10s ladder the counter
   parks at the last rung, so a slow-booting offline tablet keeps retrying
   at 10s while listeners remain instead of stranding on login.
6. **OPEN-exception counts stop scanning for missing-status rows**
   (`functions/src/payments/paymongo.ts`,
   `functions/src/payments/payment_exceptions.ts`, new
   `functions/scripts/backfill-payment-exception-status.js`): the writer
   stamps `status: 'OPEN'` on normal creates and throws on a failed
   in-transaction read (webhook 500 then redelivery re-reads cleanly; the
   non-transaction path writes no status). A one-time backfill helper +
   script stamp legacy missing-status rows via per-doc CAS transactions.
   The count's missing-status scan remains as the pre-migration fallback.
7. **Payments truncation banner is `hasMore`-driven**
   (`functions/src/payments/payment_exceptions.ts`,
   `app/src/staff/payments.ts`, `app/src/staff/dashboard.ts`): the server
   fetches limit+1 and returns `hasMore` (also true when the pre-index
   fallback scan caps); local resolves preserve it across screens/caches.
   Exactly 100 exceptions no longer claim truncation.
8. **Receipt PII clears on a new kiosk session**
   (`app/src/pages/kiosk/index.astro`): the splash clears the durable 24h
   `RECEIPT` so a previous customer's name/phone/address cannot be read by
   direct navigation on the shared tablet. `PENDING` stays durable for
   mid-flow tab-kill recovery.
9. **Ranged lifetime fallback covers every timestamp shape**
   (`functions/src/reporting/lifetime_report.ts`): the not-backfilled
   fallback scans by document ID for both ranged and all-time reports and
   filters on the derived date, so legacy orders without `dateLabel`
   (ISO-string/numeric timestamps) are included in ranged totals.
10. **Username document-ID guards** (`functions/src/auth/verify_staff.ts`,
    `functions/scripts/reset-staff-credentials.js`): `.`, `..`, and
    `__x__` fail validation with the generic auth message instead of
    throwing `internal` from Firestore.

## Evidence

- `npm run ci -- --job=site --fast` — PASS (Astro check, lint, build,
  storefront tests; 4 passed, 5 skipped).
- `npm run ci -- --job=functions --fast` — PASS (tsc, lint, unit tests;
  3 passed, 3 skipped).
- Focused suites `audit_fixes`, `payment_reconciliation`, `staff_auth`,
  `staff_credentials_script`, `daily_stats` — 157 pass, 0 fail, including
  new regression tests: refund above the old ceiling (8 charged → 7),
  sweep wrap-on-partial, `hasMore` at exactly/exceeding the cap plus the
  capped-fallback case, backfill CAS race (concurrent RESOLVE preserved),
  read-failure no-status write, bind-retry-at-cap.
- Review loop: round 1 CHANGES (D1 blocker, D2/D3 should, D4/D5 nits) →
  round 2 CHANGES (D6 should, D7/D8 nits fixed; D9 ignored by triage) →
  round 3 SHIP (D10/D11 nits fixed after the verdict).
- Screenshots of the rebuilt kiosk splash at 320/390/768/1440px confirm
  the visual is unchanged (the splash change is storage-only).
