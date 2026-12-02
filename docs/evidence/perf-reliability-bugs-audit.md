# Performance, Reliability, and Bug Fixes Evidence

## Scope

Fixes from a codebase-wide audit across `functions/` and `app/`:

- **Telegram stale-lease duplicate guard & reconciler read reduction (`functions/src/orders/send_notification.ts`):**
  - Persist `deliveredChatIds` / `paymentDeliveredChatIds` as a fallback when all `sent`-state retries fail so a reclaimed lease skips chats that already received the message.
  - Cache settled order and payment notification IDs per Firestore instance (bounded to 500 entries, 2-hour TTL) to skip repeat `order_notifications` reads across 2-minute reconciler sweeps.
- **KDS mirror clock-skew guard, transaction skip, and fast-path reads (`functions/src/orders/derived.ts`, `functions/src/orders/kds.ts`):**
  - Stamp `sourceEventAt: FieldValue.serverTimestamp()` on direct `kds_orders` mirror writes (`buildKdsMirrorWrite`) and prefer it in `kdsMirrorWatermarkMs` so container clock skew cannot drop newer Eventarc updates.
  - Skip `onOrderWritten` mirror transactions via `shouldSyncKdsMirror` when non-KDS fields change on an already KDS-visible order.
  - Read `getActiveOrders` directly from `kds_orders` via `fetchActiveOrders` when derived views are backfilled, avoiding raw `orders` scans and `getLegacyItemCounts` reads.
- **PayMongo checkout reuse validation, creation lease, and fetch diagnostics (`functions/src/payments/paymongo.ts`, `functions/src/payments/create_checkout.ts`):**
  - Log non-OK HTTP statuses and thrown errors in `fetchCheckoutSessionDetailed`.
  - Verify cached checkout sessions against PayMongo (`isCheckoutSessionReusable`) before reusing them, and acquire a 15-second `checkoutCreatingAt` lease (`claimCheckoutCreationLease`) to serialize concurrent session creation.
  - Allow `persistCheckoutSession` to replace a verified dead/expired `supersededSessionId`.
- **Frontend map pin guard, staff POS phone cap, KDS snapshot signature, SW cache, and menu assets (`app/src/kiosk/geo.ts`, `app/src/pages/kiosk/map.astro`, `app/src/kiosk/order.ts`, `app/src/pages/kiosk/checkout.astro`, `app/src/staff/kds-data.ts`, `app/src/staff/kds.ts`, `app/public/staff/sw.js`, `app/src/pages/kiosk/menu.astro`):**
  - Replace fixed 800ms `ignoreIdleUntil` timer with event-driven `createMapMoveGuard()` + `dragstart` listener.
  - Enforce `MAX_PHONE_LENGTH` (32) in `rejectionFor` for staff POS checkout.
  - Short-circuit unchanged KDS snapshots when `docChanges().length === 0` and replace full `JSON.stringify` with `kdsSnapshotSignature`.
  - Match `/staff` navigation cache entries explicitly in `app/public/staff/sw.js`.
  - Add explicit `width="384" height="384"` to kiosk menu card `<img>` tags and remove unused `app/public/kiosk/images/terra_fries.jpg`.

## Verification

- `npm --prefix functions test`: 166/166 unit tests passed (including new tests in `kds_status.test.js`, `telegram_notification.test.js`, and `payment_reconciliation.test.js`).
- `npm run ci -- --job=rules`: Firestore rules emulator and derived views emulator tests passed.
- `npm run ci -- --job=site`: Astro typecheck, ESLint, production build, dependency audit, and 122/122 site tests passed (including new tests in `kiosk.test.mjs` and `staff.test.mjs`).
- Headless screenshots captured via `node tool/screenshot.mjs` for `/kiosk/menu` (390x844, 1440x900) and `/kiosk/map` (390x844) and visually inspected.
