# Checkout Phone Number Validation Evidence

## Summary

- Added `inspectPhone()` in `app/src/kiosk/order.ts` and routed `validatePhone()` through it so customers get exact feedback when they miss a digit, add an extra digit, use the wrong prefix, keep a leading `0` after `+63`/`63`, or enter non-digit characters.
- Added live digit counter (`10 / 11`, `11 / 11 · Valid`, `12 / 12 · Valid`), inline error text, valid/invalid border and Material icon states, focus-on-submit, and deferred-on-blur `aria-invalid` / `aria-describedby` / live-region announcements in `app/src/pages/kiosk/checkout.astro`.
- Added matching `isValidPhMobile()` enforcement for non-staff orders in `functions/src/orders/place_order.ts` while keeping staff POS phone numbers optional.

## Verification

- `npm run ci`: all 14 executed steps passed (`functions` build/lint/unit tests, `rules` Firestore rules & derived-views emulator tests, `site` Astro typecheck/lint/build/storefront tests).
- Unit tests:
  - `test/site/kiosk.test.mjs`: verified `validatePhone()` and `inspectPhone()` for missing 1 digit, missing multiple digits, extra digit, wrong prefix, `+630` mistake, non-digit input, valid `09...` / `+639...` / `639...` formats, and checkout DOM validation attributes.
  - `functions/test/hardening_baseline.test.js`: verified `isValidPhMobile()` accepts valid PH formats and rejects missing/extra digits and invalid prefixes.
- Headless Chrome check on built `/kiosk/checkout/` at 390px, 768px, and 1440px (0 console errors):
  - Typing `0917 123 456` (before blur): count `10 / 11`, `aria-invalid="false"`, no premature error.
  - Blurring `0917 123 456`: `aria-invalid="true"`, `aria-describedby="phone-format-hint phone-error"`, inline error `Missing 1 digit (11 digits: 09XX XXX XXXX)`.
  - Completing `0917 123 4567`: count `11 / 11 · Valid`, `aria-invalid="false"`, green valid state, error cleared.
  - Typing extra digit `0917 123 45678`: count `12 / 11`, `aria-invalid="true"`, immediate error `1 digit too many (11 digits: 09XX XXX XXXX)`.
  - International `+63 917 123 4567`: count `12 / 12 · Valid`, `aria-invalid="false"`, green valid state.

## Visual Proof

![Mobile 390px missing 1 digit](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/mobile-390-missing.png?raw=true)
![Mobile 390px valid 11 digits](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/mobile-390-valid.png?raw=true)
![Tablet 768px missing 1 digit](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/tablet-768-missing.png?raw=true)
![Desktop 1440px valid +639 format](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/desktop-1440-valid.png?raw=true)
