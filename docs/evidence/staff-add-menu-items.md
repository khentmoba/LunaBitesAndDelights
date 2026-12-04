# Staff Add/Edit/Delete Custom Menu Items — Validation Evidence

## Summary

Verified end-to-end that staff and admin users can create, edit, toggle out-of-stock, and delete custom menu items (with name, price, category/section, Refreshments subgroup such as Coolers, description, and compressed square photo) from `/staff/menu/`, backed by `saveCustomMenuItem` and `deleteCustomMenuItem` writing to `config/menuOverrides` (no `firestore.rules`, `storage.rules`, or CSP edits).

## Automated Checks

- `npm run ci`: all 12 executed steps passed (Functions TypeScript build, ESLint promise checks, Functions unit tests including custom item CRUD + pricing enforcement in `functions/test/menu_overrides.test.js`, Firestore rules emulator tests, derived views emulator tests, Astro type check, App ESLint promise checks, Astro production build, and Storefront tests including built-HTML injection + tally checks in `test/site/menu-overrides.test.mjs`).

## End-to-End Emulator Verification

Against local Auth, Firestore, and Functions emulators in headless Chrome:

1. Signed in as staff (`anna`, role `staff`) via PIN pad on `/staff/`, opened `/staff/menu/`.
2. Opened the **Add new menu item** form, uploaded a real photo (auto-cropped and compressed client-side to `data:image/webp;base64,...`), filled `Iced Matcha Cooler` at `₱59` under `Refreshments` → `Coolers`, and saved via `saveCustomMenuItem`.
3. Verified `/` (landing page) injected `Iced Matcha Cooler` (`₱59`) under `Sweet · cold`, expanded its uploaded photo peek, and updated the bottom tally bar (`1 marked · ₱59`).
4. Verified `/kiosk/menu/` rendered `Iced Matcha Cooler` (`₱59`) with its uploaded photo directly inside `Refreshments` → `COOLERS`, tapped the rendered custom card to open its detail sheet, clicked **Add to order** (`View order (1) · ₱59`), and verified `/kiosk/cart/` showed `Iced Matcha Cooler` at `₱59` with its uploaded WebP thumbnail.
5. Verified `placeOrder` on the Functions emulator:
   - Ordering `Iced Matcha Cooler` at stale `₱49` failed with HTTP 400 (`Price mismatch for Iced Matcha Cooler`).
   - Ordering `Iced Matcha Cooler` at live `₱59` succeeded with HTTP 200 (`totalAmount: 59`).

## Visual Proof

![staff-add-form-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/staff-add-form-390.png?raw=true)
![staff-added-item-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/staff-added-item-1440.png?raw=true)
![landing-custom-item-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/landing-custom-item-390.png?raw=true)
![kiosk-coolers-custom-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/kiosk-coolers-custom-390.png?raw=true)
![kiosk-coolers-custom-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/kiosk-coolers-custom-1440.png?raw=true)
