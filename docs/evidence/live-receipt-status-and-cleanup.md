# Live Receipt Status, Shared Menu Catalog, and Storefront/Module Cleanup

## Summary

- **Live order status on `/kiosk/receipt/`**:
  - `functions/src/orders/order_status.ts`: Added `generateStatusToken`, `verifyStatusToken` (constant-time), `serializeOrderStatus` (non-PII projection), and `getOrderStatus` callable with fixed-window per-IP rate limiting (240 req/min).
  - `functions/src/orders/place_order.ts`: Mints and persists a per-order `statusToken` (excluded from `kds_orders` mirror) and returns it from both new and deduplicated `placeOrder` calls.
  - `functions/src/orders/kds.ts`: Writes `statusUpdatedAt: FieldValue.serverTimestamp()` on real status updates so the receipt displays real kitchen update times.
  - `app/src/kiosk/receipt-status.ts` and `app/src/pages/kiosk/receipt.astro`: Renders a Pink Order Pad progress tracker (`Received`, `Preparing`, `Ready`) that polls every 15s, pauses when hidden, re-arms on bfcache `pageshow`, stops on `Completed` or `Cancelled`, and never fabricates missing timestamps.
- **Single source of truth for menu prices**:
  - `tool/sync-menu-catalog.mjs` (`npm run sync:menu`) generates `functions/src/menu/generated_catalog.ts` from `app/src/data/menu.ts`.
  - `functions/src/menu/overrides.ts` and `functions/src/payments/create_checkout.ts` import the generated catalog instead of duplicating 75 item entries by hand.
  - `test/site/price-parity.test.mjs` verifies parity directly against `generated_catalog.ts`.
- **Storefront shared inline assets**:
  - Extracted shared `data-lite` probe, sticky-bar script, and feedback note-dialog CSS/JS into `app/src/storefront/` and inlined them at build time into `app/src/pages/index.astro` and `app/src/pages/menu/index.astro`, preserving 1-RTT single-`<style>`/`<script>` delivery.
- **Module splits**:
  - Extracted Telegram order formatting and static-map fetch helpers from `functions/src/orders/send_notification.ts` into `functions/src/orders/notification_format.ts` (re-exported for caller compatibility).
  - Extracted KDS card and column rendering from `app/src/staff/kds.ts` into `app/src/staff/kds-view.ts`.
- **Out of scope (intentionally untouched)**:
  - GCash/PayMongo payment flows (waiting on PayMongo approval).
  - Production-gated `firestore.rules`, `firestore.indexes.json`, and `enforceAppCheck`.

## Verification

- `npm --prefix functions test`: 221/221 passed (including new `functions/test/order_status.test.js` and updated `kds_status.test.js` / `hardening_baseline.test.js`).
- `npm --prefix functions run lint`: passed.
- `npm --prefix app run check && npm --prefix app run lint && npm --prefix app run build`: 0 errors, 0 warnings, 19 pages built.
- `npm run test:site`: 173/173 passed (including new `test/site/receipt-status.test.mjs` and updated `price-parity.test.mjs`).
- `npm run ci`: full suite (functions build/lint/unit/audit, Firestore rules + derived-views emulator tests, Astro check/lint/build/audit/site tests).
- Visual verification: headless Chrome captures of `/kiosk/receipt/` with live `Preparing` status at 390x844, 768x1024, and 1440x900 published to the `evidence` branch.
