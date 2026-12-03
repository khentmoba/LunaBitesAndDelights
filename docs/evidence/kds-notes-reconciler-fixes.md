# Evidence: Payment Reconciler, KDS, Staff Notes & Storefront Note Dialog Fixes

## Summary of Verified Fixes

1. **Skip Staff-entered GCash orders in `reconcileMissedPaymentNotifications`** (`functions/src/orders/send_notification.ts`)
   - Added `if (data.entryType === 'Staff') return false;` before checking `paymentMethod`/`paymentStatus`, matching `shouldNotifyPaymentConfirmed` in `functions/src/orders/derived.ts`.
   - Verified by unit test in `functions/test/telegram_notification.test.js` (`reconcileMissedPaymentNotifications skips staff-entered GCash orders`).

2. **Guard KDS Back button with `cameFromApp()`** (`app/src/staff/kds.ts`)
   - Updated the `back` action to require `cameFromApp() && history.length > 1` before calling `history.back()`, falling back to `/staff/dashboard` on external referrers.
   - Verified by unit test in `test/site/staff.test.mjs` (`mountKds guards external back navigation, clears cart on exit, and ignores intermediate smooth-scroll events`) covering both external-referrer fallback and same-origin `history.back()`.

3. **Prevent mobile KDS smooth-scroll tab flicker** (`app/src/staff/kds.ts`)
   - Tracked `scrollTarget` during programmatic smooth scrolls, clearing the lock on arrival, `scrollend`, user pointer/touch/wheel interaction, layout reset, teardown, or timeout fallback.
   - Verified by unit test in `test/site/staff.test.mjs` simulating intermediate scroll offsets (`0`, `300`, `600`) when jumping from tab 0 to tab 3 and confirming manual swipes resume once settled.

4. **Surface `success: false` and preserve cross-tab counts in `mountNotes`** (`app/src/staff/notes.ts`)
   - Added an explicit `res.success === false` error path instead of rendering an empty "All caught up!" list.
   - When `res.counts` is absent on filtered views (`open` or `done`), preserved the inactive tab's count instead of zeroing it.
   - Verified by unit test in `test/site/feedback.test.mjs` (`mountNotes surfaces success:false errors and preserves cross-tab counts when counts are omitted`).

5. **Clear active POS cart on KDS exit** (`app/src/staff/kds.ts`)
   - Called `cart.clear()` in `exit()` before `logout()`, matching `app/src/staff/dashboard.ts`.
   - Verified by unit test in `test/site/staff.test.mjs` asserting `cart.clear()` runs before `logout()`.

6. **Keep storefront note dialog submit locked while a request is in flight** (`app/src/pages/index.astro`, `app/src/pages/menu/index.astro`)
   - Preserved `sending` state when reopening the dialog mid-request and reset `sending` and button state on completion.
   - Verified by unit test in `test/site/feedback.test.mjs` (`storefront note dialog keeps submit locked if reopened while a submission is in flight`) and rendered headless Chrome checks on `/` and `/menu/`.

## Rendered Browser Verification

Verified in headless Chrome against `build/app` at mobile (`390x844` on `/` and `/menu/`) and desktop (`1440x900` on `/`) by submitting a note with a pending `fetch`, closing, and reopening the dialog (`disabled: true`, `text: "Sending..."`, `open: true`).

![note-dialog-home-mobile-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/note-dialog-home-mobile-390.png?raw=true)
![note-dialog-menu-mobile-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/note-dialog-menu-mobile-390.png?raw=true)
![note-dialog-home-desktop-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/note-dialog-home-desktop-1440.png?raw=true)

## Local CI Validation (`npm run ci`)

- `functions`: TypeScript build, ESLint (promise checks), unit tests, audit — PASS.
- `rules`: Firestore rules emulator tests, derived views emulator tests — PASS.
- `site`: Astro type check, ESLint (promise checks), Astro build, audit, storefront/kiosk/staff tests — PASS.
