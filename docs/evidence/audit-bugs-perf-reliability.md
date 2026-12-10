# Audit fix evidence — bugs / performance / reliability (2026-12-11)

Source: read-only subagent audit (0 Critical, 3 High, 6 Medium, 5 Low) against
`PRODUCT.md` / `CODING_STANDARDS.md` / `docs/DEPLOYMENT_STATE.md §8`. Code-only
fixes below; production-gated items stay tracked in `DEPLOYMENT_STATE.md §8`
(index/TTL deploy, backfills, PIN pepper, rules revocation, App Check).

## Fixed in this change

- **M5 — fee edits on `Completed` orders** (`functions/src/orders/fees.ts`):
  `applyOrderFees` now rejects `Completed` like `Cancelled`
  (`failed-precondition`), so a staff fee edit can no longer restate
  closed-day `dailyStats` totals via `onOrderWritten` day deltas.
  Test: `functions/test/order_fees.test.js` — completed order rejected, no write.
- **L3 — PayMongo currency check** (`functions/src/payments/paymongo.ts`):
  `paidPaymentAmountCentavos` now requires a present `PHP` currency; empty
  currency (previously accepted when the integer amount matched) returns null
  and fails safe to the exception queue.
  Tests: `functions/test/payment_reconciliation.test.js` — empty/blank/missing
  currency → null; non-PHP → null; PHP → amount.
- **D3 (review-loop nit) — exception diagnostics** (`paymongo.ts`,
  `settlement.ts`, `webhook.ts`): new `paidPaymentRejectionDetail` helper;
  currency-rejected payments record a currency-specific reason and keep the
  raw integer amount in `paidCentavos` so staff can reconcile what was paid.
  Tests: named assertions in `payment_reconciliation.test.js` and
  `hardening_baseline.test.js` (`checkPaidSession` + settlement capture).
- **L2 — report claim lease** (`daily_report.ts`, `manual_report.ts`):
  daily + manual claim TTLs 120s → 180s (longer than the 120s function
  timeout), so a slow multi-chunk Telegram send is not reclaimable
  mid-flight; aggregation still runs before the claim.
  Tests: 179999/180001 boundary pins in `hardening_baseline.test.js` for both
  daily and manual claims; lease-expiry retry test moved to 181s.

## Verified not-actionable in code

- **L1 (storefront full photo doc)**: `app/src/pages/index.astro` and
  `app/src/pages/menu/index.astro` already read the slim `menuPublic` doc
  first (`menuPublicEndpoint`) with the full doc as fallback, photos load
  lazily via `__lunaLoadMenuPhotos`, and server pricing self-seeds
  `menuPublic` (`loadMenuConfig` in `functions/src/menu/overrides.ts`) so the
  fallback window ends after the first cold pricing load.
- **L4 (emulator port rewrite)**: build-time env injection already present in
  `app/astro.config.mjs` (vite `define` for the three emulator ports); the
  CDP text rewrite in `tool/parity/emulator_ports.mjs` is only the
  ephemeral-port fallback, and the `build-manifest.json` flavor marker
  covers the serve guard.

## Production-gated (unchanged, tracked in DEPLOYMENT_STATE §8)

- H1 derived-views backfill (`stats_meta/dailyStats.backfilledAt`) — reports
  hard-fail past 20,000 orders until it runs.
- H2/H3/M1/M6 `firebase deploy --only firestore:indexes` (kds_orders
  composite, TTL overrides, paymentExceptions index, orders sweep index).
- M2 `STAFF_PIN_PEPPER` provisioning before binding the secret.
- M3 `firestore.rules` revocation/`auth_time` check for the KDS listener.
- M4 App Check `enforceAppCheck` after Console metrics confirm zero drops.
- L5 retire the missing-status count scan after the A3 backfill verifies clean.

## Commands run

- `npm --prefix functions test` — 362/362 pass (was 361; +1 new test).
- `npm run ci` — all 14 executed steps pass: TS build, lint (functions+app),
  Astro type check, storefront build, audit (app+functions), unit tests,
  site tests, Firestore rules tests (emulator), derived-views emulator
  tests, full emulator E2E (order+staff+fees+nav in real Chrome).
  Skipped locally (expected): gitleaks (linux-only; runs in CI), PR-proof
  step (needs PR context).
