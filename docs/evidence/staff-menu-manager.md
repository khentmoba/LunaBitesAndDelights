# Staff Menu Manager (Out of Stock & Live Pricing) — Validation Evidence

## Summary

Verified end-to-end that staff and admin users can mark any menu item out of stock and adjust any item or variant price live via `/staff/menu/`, backed by `updateMenuOverride` and Firestore `config/menuOverrides` (existing public-read, server-write rule in `firestore.rules`).

## Automated Checks

- `npm run ci`: all 12 executed steps passed (Functions TypeScript build, ESLint promise checks, Functions unit tests including `functions/test/menu_overrides.test.js`, Firestore rules emulator tests, derived views emulator tests, Astro type check, App ESLint promise checks, Astro production build, and Storefront tests including `test/site/menu-overrides.test.mjs` and `test/site/price-parity.test.mjs`).

## End-to-End Emulator Verification

Against local Auth, Firestore, and Functions emulators in headless Chrome:

1. Signed in as staff (`anna`, role `staff`) via PIN pad on `/staff/`, opened `/staff/menu/` from the Dashboard `Menu Manager` tile.
2. Marked `Choco Oreo Ice Cream` (`e6`) and `Vanilla Cheese Ice Cream` (`e7`) out of stock and changed `Couple Snack Combo` (`c3`) from `₱169` to `₱198` via `updateMenuOverride`.
3. Verified `/` (landing page) hid `e6` and `e7` and updated `Combo 3` to `₱198`.
4. Verified `/kiosk/menu/` hid `e6` and `e7` under Extras and updated `Couple Snack Combo` to `₱198` under Combo Meals.
5. Verified `placeOrder` on the Functions emulator:
   - Ordering `Choco Oreo Ice Cream` failed with HTTP 400 (`Choco Oreo Ice Cream is currently out of stock. Please remove it from your order.`).
   - Ordering `Couple Snack Combo` at stale `₱169` failed with HTTP 400 (`Price mismatch for Couple Snack Combo`).
   - Ordering `Couple Snack Combo` at live `₱198` succeeded with HTTP 200 (`totalAmount: 198`).

## Visual Proof

![staff-menu-oos-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/staff-menu-oos-390.png?raw=true)
![staff-menu-combos-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/staff-menu-combos-1440.png?raw=true)
![landing-overrides-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/landing-overrides-390.png?raw=true)
![kiosk-extras-oos-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/kiosk-extras-oos-390.png?raw=true)
![kiosk-combos-198-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/kiosk-combos-198-390.png?raw=true)
![kiosk-combos-198-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/kiosk-combos-198-1440.png?raw=true)
