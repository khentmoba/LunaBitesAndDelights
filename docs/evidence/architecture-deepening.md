# Architecture Deepening Evidence

Six deepening refactors across `app/` and `functions/`:

1. **Staff callable seam** (`app/src/staff/call.ts`): unified error classification, session-expiry teardown, and user-facing failure messages across `kds.ts`, `dashboard.ts`, `menu-manager.ts`, `notes.ts`, `reports.ts`, `nav.ts`, and `console.ts`; removed `isAuthErrorText` string re-parsing from `session.ts` and deduplicated `console.ts`'s `sendReport` onto `nav.ts`'s `triggerTelegramSummary`.
2. **KDS feed state machine** (`app/src/staff/kds-feed.ts`): extracted the live-listener / initial-fallback / cache-stall / polling / reconnect / lookback-refresh ladder out of `mountKds` into a command-driven state machine with injectable clock, cache, callable, and listener adapters.
3. **PayMongo settlement pipeline** (`functions/src/payments/settlement.ts`): unified the five-step paid settlement sequence across `verify_payment.ts`, `webhook.ts`, and `create_checkout.ts`; moved `formatPaymentConfirmedMessage` out of `paymongo.ts` into `orders/notification_format.ts`; extracted `findReusableStoredCheckout` in `create_checkout.ts`.
4. **Unified notification ledger** (`functions/src/orders/send_notification.ts`): collapsed order and payment Telegram delivery, claim evaluation, backoff persistence, settled-cache eviction, and reconciler sweeps into one kind-parameterized ledger keeping the stored Firestore schema unchanged.
5. **Checkout submit pipeline** (`app/src/kiosk/checkout-submit.ts`): extracted validation order, idempotency-key lifecycle, `placeOrder` error taxonomy, live menu re-sync, and receipt/GCash handoff out of `app/src/pages/kiosk/checkout.astro` behind a 5-variant outcome union.
6. **Menu config contract** (`app/src/kiosk/menu-config-contract.ts` + `functions/src/menu/overrides.ts`): centralized client schema limits (`MAX_MENU_PRICE`, `MAX_IMAGE_DATA_URL_CHARS`, `CLIENT_IMAGE_COMPRESS_TARGET_CHARS`, section/subgroup sets) and normalization behind a thin REST adapter in `app/src/kiosk/menu-overrides.ts`, extracted `applyCustomMenuOverrideMutation` in `functions/src/menu/overrides.ts`, and added a client/server contract parity test in `test/site/price-parity.test.mjs`.

## Validation Commands & Observed Results

- `npm run ci`: all 12 executed steps passed (0 failures):
  - `functions`: TypeScript build, ESLint promise checks, 223 unit tests (including `settleVerifiedPaidSession` and `applyCustomMenuOverrideMutation`), dependency audit.
  - `rules`: Firestore rules emulator tests and Functions + Firestore derived-views emulator tests.
  - `site`: Astro `astro check` (0 errors), ESLint promise checks, Astro production build (19 pages), 176 site tests (including `createStaffCaller`, `createKdsFeed` fake-clock tests, `submitCheckoutOrder` tests, and client/server menu-config contract parity).
- `PUBLIC_FIREBASE_EMULATORS=1 npm --prefix app run build` + `npm run e2e:staff`: passed (exit code 0) in headless Chrome against live Auth, Firestore, and Functions emulators (PIN sign-in, live KDS `Pending -> Preparing -> Ready` transitions with mirror sync, staff dashboard stats, and logout).
