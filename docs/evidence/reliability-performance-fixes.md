# Reliability, Performance & Bug Fixes — Validation Evidence

## Summary of Changes

1. **GCash `PAYMENT_FAILED` recovery (`app/src/pages/kiosk/gcash.astro`)**: Replaces `OPEN PAYMENT PAGE` with `RETRY PAYMENT` when `verifyCheckoutPayment` reports `PAYMENT_FAILED`, allowing customers to create a fresh PayMongo checkout session without cancelling and recreating their order.
2. **Staff Notes tab-switch race guard (`app/src/staff/notes.ts`)**: Captures `fetchSeq` before `updateFeedbackStatus` and delegates post-mutation state updates to `applyNoteToggleState`, triggering a refresh instead of mutating or removing items from a newly switched tab.
3. **Resilient feedback Telegram delivery (`functions/src/feedback/notes.ts`)**: Routes `submitFeedback` Telegram delivery through `sendToAll(..., { parse_mode: undefined })` via `deliverFeedbackTelegram` so notes inherit supergroup `migrate_to_chat_id` redirects and transient retry/429 handling.
4. **Storefront note-sheet request timeout (`app/src/pages/index.astro`, `app/src/pages/menu/index.astro`)**: Adds a 15-second `AbortController` timeout to the inline note-sheet `fetch()` so stalled mobile connections recover cleanly.
5. **Settled-cache marking for exhausted reconciler retries (`functions/src/orders/send_notification.ts`)**: Calls `markSettled` when order or payment notifications hit `maxAttempts`, stopping repeat `db.getAll` reads and warning logs every 2 minutes across the 24-hour lookback window.
6. **Early checkout session ownership check (`functions/src/payments/verify_payment.ts`)**: Validates `hasMatchingCheckoutSession(orderData, sessionId)` before calling PayMongo's HTTP API.
7. **Parallel post-auth writes (`functions/src/auth/verify_staff.ts`)**: Runs independent `clearLoginAttempts`, `clearWindowBudget`, `lastLoginAt` update, and `createStaffToken` calls concurrently via `Promise.all`.

## Verification

- **Local CI (`npm run ci`)**: All `functions` (185 unit tests, build, lint, audit), `rules` (Firestore rules + derived views emulator tests), and `site` (Astro check, lint, build, storefront tests) passed.
- **Headless Chrome E2E (`/kiosk/gcash/`)**:
  - Verified `PAYMENT_FAILED` transitions `OPEN PAYMENT PAGE` to hidden and `RETRY PAYMENT` to visible with the error banner.
  - Verified clicking `RETRY PAYMENT` triggers a fresh `createCheckoutSession` (`createCount = 2`), clears the error banner, and restores `OPEN PAYMENT PAGE`.

## Visual Proof

![GCash PAYMENT_FAILED retry mobile](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/gcash-retry-mobile.png?raw=true)

![GCash PAYMENT_FAILED retry desktop](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/gcash-retry-desktop.png?raw=true)
