# Audit fixes (2026-12-11) — bugs / performance / reliability

Read-only audit by a same-model subagent (`magpie/meta/muse-ember-1.1`, max
thinking) reported 9 findings (0 critical, 2 high, 3 medium, 4 low). This PR
fixes every code-fixable item. The remaining high/medium items share one root
cause — the coordinated `firestore:indexes` deploy and the derived-views
backfill are declared in-repo but not live in production
(`docs/DEPLOYMENT_STATE.md` §8) — and are owner-gated: per `AGENTS.md`, never
run `firebase deploy`, edit `firestore.rules`, or run production backfills
without explicit user instruction. Commands and post-deploy verification are
listed per finding below.

## Fixed in this PR (code)

### F6 — LOW · bug · staff session gate could resurrect cached snapshot after sign-out
`app/src/staff/session.ts:300`: `current ?? cachedStaff()` treated "known
signed-out" (`null`) the same as "unknown yet" (`undefined`), so any leftover
snapshot re-painted staff to a signed-out caller. Fixed to the sentinel check
used elsewhere in the file: `current === undefined ? cachedStaff() : current`.
The same `??` conflation in the bind-retry preserved read (`session.ts:272`)
was aligned to the same sentinel form in review round 1.
Verify: new source-shape regression test ("known-signed-out never resurrects"
in `test/site/audit-fixes.test.mjs`) asserting both sites use the sentinel
form and no `current ?? cachedStaff()` remains; the unknown-yet branch still
falls back to the snapshot. No runtime E2E leg exercises
`current === null` with a lingering snapshot (the `e2e:staff` logout leg
asserts redirect/kiosk/IndexedDB, not a staff-route reload), so the source
assertion is the regression guard. `npm run e2e:staff` still passes (sign-in
→ board → logout flow unaffected).

### F7 — LOW · reliability · stale-but-authentic PayMongo webhook dropped with warn log only
`functions/src/payments/webhook.ts`: added `verifyPaymongoSignatureDetailed()`
returning `valid | stale-timestamp | invalid`; the boolean
`verifyPaymongoSignature()` is now a thin wrapper (existing callers/tests
unchanged). A correctly HMAC-signed PAID delivery whose `t` is outside the
300 s freshness window now persists a durable `paymentExceptions` row naming
the session and still returns 401 (stale signatures never settle — replay
risk). Non-paid stale events stay log-only (no verified money, no queue
noise). The customer-tap verify path remains the settlement backstop.
Verify: new `payment_reconciliation.test.js` case
("distinguishes stale-authentic from invalid") + updated
`hardening_baseline.test.js` source-shape assertions (incl. the
paid-event gate); full functions suite pass. Suggested manual emulator
spot-check (not yet run): POST correctly-signed paid webhook with
`t = now − 3600` → expect 401 + `paymentExceptions/{session}` row; fresh
signature still settles via `npm run e2e:order`. A runtime handler-level
test for the stale branch remains a follow-up (LOW-2, review round 2).

### F8 — LOW · performance · sync scrypt helpers blocked the event loop
`functions/src/util/security.ts`: deleted the deprecated sync
`hashPassword`/`verifyPassword` (`crypto.scryptSync`). Callers were the
functions unit test plus four E2E/tooling scripts; all migrated to the
existing async pair (`hashPasswordAsync`/`verifyPasswordAsync`):
`functions/test/staff_auth.test.js`, `tool/parity/staff_e2e.mjs`,
`tool/parity/fees_e2e.mjs`, `tool/staff_nav_check.mjs`,
`tool/staff_nav_probe.mjs`. Production login paths already used async.
Verify: `npm --prefix functions test` pass; repo-wide
`rg "scryptSync|hashPassword\(|verifyPassword\("` (excluding
`node_modules`, `functions/lib`, `docs/`) returns no matches;
`npm run ci -- --job=e2e` (order/staff/fees/nav in real Chrome) passes.

### F9 — LOW · reliability · E2E runner had no timeouts
`tool/e2e.mjs`: reset `fetch` passes `AbortSignal.timeout(10_000)`; inner
suite `spawnSync` gets `timeout: 10 * 60 * 1000` and surfaces
`res.error`/`res.signal` in the PASS/FAIL summary; `runCommand` (builds +
the outer `emulators:exec` wrapper) gets a 15-minute timeout with
`res.error` surfacing before exit. A wedged suite, build, or emulator boot
now fails with a named error instead of hanging until the CI job kill.
Verify: `npm run ci -- --job=e2e` happy path passes (order/staff/fees/nav);
timeouts are generous relative to observed suite durations (~80 s total).

## Owner-gated (not in this PR) — F1, F2, F3, F5 + F4 follow-up

Live check run read-only from this checkout (`check:indexes-drift` resolves
credentials from the local Firebase CLI session): all three composites and
all eight TTL overrides are still missing in production `lunaexpress`:

```
missing in production: paymentExceptions|COLLECTION|status:ASCENDING,lastSeenAt:DESCENDING
missing in production: kds_orders|COLLECTION|status:ASCENDING,ts:DESCENDING
missing in production: orders|COLLECTION|paymentStatus:ASCENDING,timestamp:ASCENDING
TTL override not live in production: stats_events|expireAt
TTL override not live in production: rate_limits|expireAt
TTL override not live in production: login_attempts|expireAt
TTL override not live in production: kds_orders|expireAt
TTL override not live in production: order_notifications|expireAt
TTL override not live in production: daily_reports_sent|expireAt
TTL override not live in production: paymentExceptions|expireAt
TTL override not live in production: customer_feedback|expireAt
```

Until the deploy lands, the already-coded bounded fallbacks run on hot staff
paths (up to 20,000-doc lifetime/analytics scans, 2,001-doc KDS polls,
1,000–2,000-doc payment-exception scans, unbounded side-collection growth).
No code change is needed for F1/F2/F3/F5 — the fast paths are already in
place and engage automatically once the indexes/backfill are live.

Ordered owner runbook:

1. **F2/F3/F5** — `firebase deploy --only firestore:indexes` (also deletes
   the three orphaned `pasugo_*` indexes, SEC-02). Before relying on TTL
   expiry, confirm no open `paymentExceptions` queue needs manual Console
   reads (DEPLOYMENT_STATE §8 runbook).
2. **F1** — derived-views backfill: dry-run, then
   `node functions/scripts/backfill-derived-views.js --apply`, then confirm
   `stats_meta/dailyStats.backfilledAt` present via a direct Firestore read.
3. **F3 (cont.)** — `functions/scripts/backfill-payment-exception-status.js`
   until a dry-run reports `missingStatusFound: 0` (§8 A3). Do not delete
   the missing-status fallback scan before that clean dry-run.
4. **F4 follow-up PR (after step 1)** — add `.orderBy('timestamp')` to the
   sweep query in `functions/src/orders/expire_unpaid.ts` and drop the
   rotating cursor. Do not flip the query before the
   `(orders: paymentStatus, timestamp)` index is live — the `in` +
   `orderBy` form fails `FAILED_PRECONDITION` without it. Verify with the
   emulator sweep fixtures (`npm run e2e:order`) and consecutive clean
   daily sweep logs.

Post-deploy verification (all read-only/emulator):

- `npm --prefix functions run check:indexes-drift` exits clean.
- `npm run e2e:staff` — dashboard/analytics/lifetime/KDS/History paint with
  no `failed-precondition` and no fallback-scan warnings in functions logs.
- `npm run check:staff-nav` — live board + History toggle.
- Lifetime screen loads from `dailyStats` docs (functions log:
  `from N dailyStats docs`) on a cold instance.

## Explicit non-findings (checked, sound)

Money/auth paths verified sound by the audit: server-authoritative pricing,
idempotency fingerprints, checkout lease/session persistence, settlement,
webhook HMAC + pay-again verification, Telegram claim/lease dedupe, and
derived-view guards. `enforceAppCheck` OFF on the five public callables is
deliberate and documented (DEPLOYMENT_STATE §3/§8 SEC-04); the dormant GCash
pipeline is intentional (PRODUCT.md / §8). Neither is a code defect here.
