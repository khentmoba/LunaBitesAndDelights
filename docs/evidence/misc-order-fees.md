# Miscellaneous Order Fees — Validation Evidence

## Summary

Staff can put their own charges on an order — a delivery fee the rider agreed on, a lunch box, packaging, anything priced by hand — from the two places an order is touched:

- **Live Orders** (`/staff/kds/`): a `FEE` button on every open order card opens the fee sheet. Saving calls the new `updateOrderFees` callable, which re-prices the stored items, adds the fees, and rewrites `totalAmount` plus the `kds_orders` mirror.
- **POS walk-in** (`/kiosk/checkout/` as a signed-in staff member): an `ADD A FEE` button inside the order summary. The fees ride on the checkout draft, show in the summary, and go to `placeOrder` with the order.

A kiosk shopper never sees the button, and `placeOrder` drops any fees a non-staff caller sends.

## What changed

| Layer | File | Behaviour |
| --- | --- | --- |
| Callable | `functions/src/orders/fees.ts` | `normalizeFees`, `orderTotals`, `applyOrderFees`, and the staff-only `updateOrderFees` |
| Order create | `functions/src/orders/place_order.ts` | Staff `fees` validated, `totalAmount = items + fees`, fees in the idempotency fingerprint |
| KDS projection | `functions/src/orders/kds.ts` | `fees` and `feesTotal` carried on `projectOrder` / `projectKdsMirrorOrder` |
| Fee rules (client) | `app/src/kiosk/fees.ts` | Same limits and messages the callable enforces |
| Fee sheet | `app/src/kiosk/fee-sheet.ts`, `fee-sheet.css` | One dialog shared by the board and the POS checkout |
| Board | `app/src/staff/kds.ts`, `kds-data.ts`, `kds.css` | Fee button, fee lines on the card and kitchen ticket, fees in the snapshot signature |
| POS | `app/src/pages/kiosk/checkout.astro`, `receipt.astro`, `app/src/kiosk/order.ts`, `handoff.ts` | Fee button in the summary, fees in the total, fees on the receipt |

## Rules the server enforces

- At most 8 fee lines per order, each with a 1–40 character name and a whole-peso amount of ₱1–₱20,000.
- Fees total at most ₱50,000, and the rebuilt order total at most ₱1,000,000.
- The order total is always rebuilt from the **stored** items plus the fees; a client-supplied total is never trusted.
- A cancelled order refuses fee changes (`failed-precondition`); a missing one is `not-found`.
- Fees are only accepted from staff: `placeOrder` ignores `fees` for a non-staff caller, and `updateOrderFees` calls `requireStaff`.

## Automated checks

- `npm run ci` — all executed steps passed (Functions TypeScript build, ESLint, Functions unit tests, Firestore rules and derived-views emulator tests, Astro type check, App ESLint, Astro production build, storefront/kiosk/staff site tests).
- `functions/test/order_fees.test.js` — 13 cases: fee validation, totals from stored items, junk item rows, duplicate saves, clearing, cancelled/missing orders, and the mirror write.
- `test/site/kiosk.test.mjs` — fee rules and amounts (including that `30.00` reads as 30 and `5.50` is refused), the receipt handoff with and without fees, and a structural guard that `checkout.astro` reads `draft.fees` only through `effectiveFees()`.
- `test/site/staff.test.mjs` — fee lines on the card, the food-vs-total split, the snapshot signature, and the dispatch note.

## End-to-end emulator verification

`npm run e2e:fees` runs against local Auth, Firestore and Functions emulators in headless, muted Chrome and asserts every value below. Raw run output: `docs/evidence/misc-fees-e2e.json`.

1. Seeded `orders/e2e-fees-1` (2× `S3 – Shawarma Rice`, 1× `Milo Craze`, `totalAmount: 263`) and waited for its `kds_orders` mirror.
2. Signed in on `/staff/` with the PIN pad as `anna` (role `staff`). The card read `TOTAL: ₱263` with a `FEE` button.
3. Tapped `FEE`, the sheet opened on `ORDER FEES` / `#LU-E2E-FEE · Ana Reyes` with `No fees on this order yet.` and `ORDER TOTAL ₱263`.
4. Picked the `Lunch box` chip, typed `20`; the sheet previewed `ORDER TOTAL ₱283`, then `SAVE FEES`.
5. Firestore `orders/e2e-fees-1` → `fees: [{ label: 'Lunch box', amount: 20 }]`, `feesTotal: 20`, `totalAmount: 283`. Mirror `kds_orders/e2e-fees-1` → `fees` and `total: 283`. The card then read `Lunch box +₱20`, `TOTAL: ₱283`, `COLLECT ₱283`, button `FEES`, snack `Fees saved · new total ₱283`.
6. Loaded `/kiosk/checkout` as the same staff member with a 2-line cart (`₱99 + ₱39 = ₱138`); it read `POS CHECKOUT`, `TOTAL ₱138`, button `ADD A FEE`.
7. Opened the sheet and typed `Delivery fee` / `30.00` — a whole amount written with a decimal tail. The sheet previewed `ORDER TOTAL ₱168`, not `₱3168`, so a typed decimal is never glued onto the whole part.
8. Saved: the summary read `Delivery fee +₱30` and `TOTAL ₱168`, button `EDIT FEES`. The rider-confirms notice hid, because a delivery fee was priced.
9. Tapped `CONFIRM POS ORDER`. `placeOrder` returned a Staff `Walk-In` order: `fees: [{ label: 'Delivery fee', amount: 30 }]`, `feesTotal: 30`, `totalAmount: 168`, items `1x S3 – Shawarma Rice`, `1x Purple Taro`.
10. The receipt page showed `Delivery fee +₱30` and `GRAND TOTAL ₱168`.
11. Reloaded `/kiosk/checkout` while still signed in: the fee row and `TOTAL ₱168` came back, so a POS staff member does not lose their fees to the staff-role resolution on first load. The run types into the name field during the pre-role window (6–8 `persist()` calls) so the step fails if `restore()` ever wipes `draft.fees` again: with the wipe reintroduced the step reports 0 fee rows and `₱138` and the run exits 1.
12. Dropped the staff session (deleted the Auth IndexedDB row), left the saved POS draft carrying a ₱30 fee in `sessionStorage`, and loaded `/kiosk/checkout` as a walk-in customer would find it: **0 fee rows**, the fee list and `ADD A FEE` button both hidden, and `TOTAL ₱138` — the food only. A POS draft cannot follow the tablet into a shopper's session.

## Visual proof

Board, 1440px — before, then with the fee on the card:

![misc-fees-kds-before-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-kds-before-1440.png?raw=true)
![misc-fees-kds-after-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-kds-after-1440.png?raw=true)

Fee sheet, 1440px — empty, then filled:

![misc-fees-sheet-empty-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-sheet-empty-1440.png?raw=true)
![misc-fees-sheet-filled-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-sheet-filled-1440.png?raw=true)

Board at 768px and 390px:

![misc-fees-kds-after-768.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-kds-after-768.png?raw=true)
![misc-fees-kds-after-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-kds-after-390.png?raw=true)

POS checkout at 390px — before, the sheet, after:

![misc-fees-pos-before-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-pos-before-390.png?raw=true)
![misc-fees-pos-sheet-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-pos-sheet-390.png?raw=true)
![misc-fees-pos-after-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-pos-after-390.png?raw=true)

POS checkout at 1440px, the receipt the customer gets, and the same checkout after the staff session is dropped:

![misc-fees-pos-after-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-pos-after-1440.png?raw=true)
![misc-fees-receipt-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-receipt-390.png?raw=true)
![misc-fees-pos-no-staff-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/misc-fees-pos-no-staff-390.png?raw=true)
