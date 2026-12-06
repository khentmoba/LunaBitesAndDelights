# Audit Hardening — Bugs, Performance & Reliability (2026-12-06)

## Scope

Fixes from the full-codebase audit on `45b499e`, covering backend payments/GCash integrity, KDS & notification performance/reliability, staff auth & menu overrides, reporting/scripts/CI, and kiosk/staff frontend bugs.

Production-gated Firestore rules (`firestore.rules` items B1/B8) and composite index rollouts (`firestore.indexes.json`) were intentionally left untouched per `docs/DEPLOYMENT_STATE.md`.

## Summary of Changes

### Backend Payments & GCash Money Integrity
- **`functions/src/orders/fees.ts`**: Blocked fee mutations on unpaid GCash orders (`failed-precondition`) so checkout totals and PayMongo paid amounts cannot diverge.
- **`functions/src/payments/create_checkout.ts`**: Preserved existing manual fees in `totalAmount` inside `persistCheckoutSession` while keeping `verifiedTotal` set to food-only `itemsTotal`; parallelized `requireOrderDoc` and `loadMenuConfig`.
- **`functions/src/payments/paymongo.ts`, `webhook.ts`, `verify_payment.ts`**: Preferred `verifiedTotal` over `totalAmount` when validating paid GCash amounts (`expectedPaidAmountPhp`), exposed refusal details via `onRefusal`, and persisted unattached/refused paid sessions durably into `paymentExceptions/{sessionId}` (best-effort with error logging so transient Firestore issues never fail a handled webhook).

### Backend Orders, KDS, Notifications & Expiry
- **`functions/src/orders/kds.ts`**: Added a single-field `where('status', 'in', ['Pending', 'Preparing', 'Ready'])` fast path in `fetchActiveOrders` when `useMirror && !includeCompleted` (no composite index required), filtering by the 7-day mirror `ts` lookback and sorting descending by `ts` before capping to `maxDocs`; updated `kdsMirrorDoc` to use `max(timestamp, paidAt)` so late-paid GCash orders stay visible in the 7-day KDS lookback.
- **`functions/src/orders/send_notification.ts`**: Moved `reconcileOrderNotifications` from every 2 minutes to every 5 minutes while extending `RECONCILE_LOOKBACK_MS` from 2h to 6h (`RECONCILE_MAX_ATTEMPTS = 72`), reducing idle read volume by 60% while tripling outage recovery headroom; tightened `fetchMapImage` timeout from 6s to 3s.
- **`functions/src/orders/expire_unpaid.ts`**: Extended stale-unpaid sweep to expire `PAYMENT_FAILED` alongside `AWAITING_PAYMENT` via single-field `in` query, and added `timeoutSeconds: 540, maxInstances: 1`.
- **`functions/src/orders/place_order.ts`**: Prevented false `already-exists` rejections on retries of renamed custom items by letting the transactional check evaluate canonicalized items when the raw pre-check hash differs.

### Backend Auth, Menu, Reporting & Tooling
- **`functions/src/auth/verify_staff.ts` & `functions/scripts/reset-staff-credentials.js`**: Added `staff_pin_index/{sha256(pin)}` for O(1) PIN login lookups (with legacy fallback, stale-index pruning, and transactional backfill) and transactional PIN uniqueness verified against actual `pinHash` in both `updateStaffPin` and `resetStaffCredentials`.
- **`functions/src/menu/overrides.ts` & `create_checkout.ts`**: Resolved custom menu items before legacy `MENU_PRICES` entries and built-in OOS overrides so custom items sharing retired/built-in names use their own price and stock; added a 30s bounded `WeakMap` TTL cache to `loadMenuConfig` invalidated on every menu mutation.
- **`functions/src/reporting/daily_report.ts`**: Added a bounded per-db in-memory sent guard to heal expired `sending` leases after sent-state persist failures instead of duplicate-sending on warm retries.
- **`functions/src/reporting/lifetime_report.ts`**: Checked `isDailyStatsBackfilled(db)` before querying `dailyStats` and bounded the `dailyStats` scan to `3650` docs.
- **`functions/scripts/backfill-derived-views.js`**: Skipped overwriting today's live `dailyStats` document by default in CLI runs unless `--include-today` is passed.
- **`functions/scripts/check-prod-config.js`**: Added `evaluateProdConfigHealth` and a `--strict` flag that exits non-zero on drift/misconfiguration.
- **`tool/ci-local.mjs`**: Added a 10-minute default per-step timeout (exit 124) and `--strict` mode for skipped non-install steps.

### Frontend Kiosk & Staff
- **`app/src/kiosk/cart.ts`, `order.ts`, `pages/kiosk/checkout.astro`**: Keyed cart line identity by `(menuItemId, name, variant)`, refreshed line price on `cart.add`, returned server `errorMessage` on `placeOrder` errors, respected explicit `res.telegramSent === false`, and re-synced stale cart prices/stock against live `fetchMenuConfig({ bypassCache: true })` on checkout `failed-precondition` / `invalid-argument` errors.
- **`app/src/kiosk/fees.ts`**: Enforced `MAX_FEES_TOTAL` (₱50,000) inside `normalizeFeeList`.
- **`app/src/kiosk/menu-overrides.ts` & `app/src/staff/menu-manager.ts`**: Aligned `syncCartWithOverrides` custom-before-base precedence and `menuItemId` canonicalization with the server, added a 60s in-memory TTL cache and `throwOnError`/`bypassCache` options to `fetchMenuConfig`, switched Menu Manager to strict mode so failed fetches preserve existing state, bumped `fetchSeq` on mutations to prevent slow GET overwrites, and debounced Menu Manager search input (120ms).
- **`app/src/staff/dashboard.ts`**: Always reset cached `allOrders` on `fetchData()` so the "All orders" sheet stays fresh.
- **`app/src/staff/kds.ts`**: Surfaced live listener truncation when `snap.docs.length >= KDS_LIMIT` and eased fallback polling from 10s to 20s.
- **`app/src/staff/router.ts`**: Skipped idle chunk prefetch on `slow-2g`, `2g`, and `3g` connections in addition to `saveData`.
- **`app/src/staff/session.ts`**: Added bounded exponential backoff and `visibilitychange` retries alongside `online` for deferred staff token verification.
- **`app/public/kiosk/kiosk-sw.js`**: Bumped cache to `luna-kiosk-v2`, switched kiosk HTML navigation to network-first with cache fallback, returned cache hits immediately for hashed `/_astro/` assets without starting a network request, and used stale-while-revalidate for unhashed static assets.

## Verification

- `npm run ci` — all 12 executed steps passed (functions build/lint/unit tests + emulator rules & derived-views tests + Astro check/lint/build/audit + storefront tests):
  - `functions/test/audit_fixes.test.js`: 9 new behavioral tests covering B2, B3, D1, C2, B7, B5, C3, B4/C6, D5, plus F1 lookback/ts-sort and F3 custom-vs-OOS precedence.
  - `test/site/audit-fixes.test.mjs`: 3 new behavioral tests covering A5, A3, and F3 custom-item precedence + `menuItemId` canonicalization.
- Headless checkout verification screenshots published to `evidence` branch (`152d60f`):
  - `audit-checkout-390.png` (390×844)
  - `audit-checkout-1440.png` (1440×900)
