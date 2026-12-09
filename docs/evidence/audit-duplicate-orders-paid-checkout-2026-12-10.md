# Audit fixes — duplicate orders, paid-checkout bounce, KDS board halt (2026-12-10)

A max-thinking subagent audited the repo read-only and returned three confirmed
findings (plus rejected false positives: CSP double-header, notification-sweep
cost, `sendToAll` prefix resend, modal `showModal` stacking, GCash-cancel→Cash —
all verified non-bugs against production/code). This change fixes all three.

## F1 (MEDIUM) — post-submit type/pin edit created a second live order

`placeOrder` commits the order, then the response can be lost (45 s client
deadline). The client kept its idempotency key for the retry, but two edits
threw the key away first:

- `app/src/pages/kiosk/checkout.astro` — `selectCheckoutTile` called
  `clearPending()` on an order-type change (and on GCash→Cash).
- `app/src/pages/kiosk/map.astro` — `confirm()` discarded the pending state
  when the pin moved.

Keeping the key alone would not have worked: both server dedupe fingerprints
(`orderIdentityFingerprint`, `orderCartFingerprint`) included `type` and
`lat`/`lng`, so a correction could never match and the server threw
`already-exists`.

**Fix**

- `functions/src/orders/place_order.ts`: new `fulfilmentCorrectionInput`
  blanks `type`/`customerAddress`/`lat`/`lng` (plus contact fields) out of
  both dedupe fingerprints. Payment method and entry type still pin identity.
- New `buildPendingCorrectionWrite` persists name/phone/address **and**
  `type`/`lat`/`lng`/`totalDistance` on the order doc + KDS mirror, only
  while `status === 'Pending'`. All three dedupe-success paths use it
  (early-read, main transaction, and the validation-throw relaxed path).
  Delivery corrections are re-validated before the transaction (address +
  pin required for non-staff), so a Pickup correction carries `lat/lng=null`
  and `totalDistance=0`.
- `paymentStatus` is recomputed **only when a Staff correction crosses the
  POS boundary** (`storedPosSale` from the stored type vs the corrected
  type): Walk-In/Others↔Pickup/Delivery flips PAID↔derived. Within a side
  the stored value is settlement truth — a PayMongo-settled GCash PAID is
  never demoted by a pin/type correction (D7 regression).
- Client: the tile handler and the map `confirm()` no longer discard pending
  idempotency state.

## F2 (LOW, latent — GCash tile disabled) — paid order bounced to checkout

`createCheckoutSession` threw `failed-precondition` ("Order is already paid")
for a PAID order outside the 45-minute session-reuse window, and the GCash
page treats every `failed-precondition` as "the menu moved" — bouncing a
paying customer back to checkout with a live cart.

**Fix** (`functions/src/payments/create_checkout.ts`): `isOrderAlreadyPaid`
(GCash + PAID, Completed included — a paid-and-completed order still needs
its receipt; only Cancelled excluded) is checked after `requireOrderAccess`
and before eligibility, returning `{ success: true, alreadyPaid: true }`.
The client already handles `alreadyPaid` by saving the receipt. Genuine
price/total mismatches still throw `failed-precondition`.

## F3 (LOW) — one ALERT retry could halt the kitchen board

`sendOrderNotification` threw `permission-denied` on an order-reference
mismatch (legacy doc without a string `orderId`). The staff caller classifies
`permission-denied` as an expired session, and the KDS halts its feed — one
bad ALERT tap froze the whole board despite a valid session.

**Fix** (`functions/src/orders/send_notification.ts`): reference mismatch now
throws `failed-precondition` (the caller is already `requireStaff`-gated), so
it surfaces as a per-order rejection/snack. `isAuthCode` still treats a real
`permission-denied` as auth everywhere else.

## Proof (this session, working tree)

- `cd functions && npm run build` — tsc clean; `npm run lint` — eslint clean.
- `cd functions && npm test` — **285 pass / 0 fail** (was 283; +fulfilment
  correction suite, +`isOrderAlreadyPaid` suite, moved-pin negative control
  inverted to the new dedupe semantics). New coverage: type-change and
  moved-pin retries dedupe; Cash→GCash switch still rejects; Pending-only
  correction write (no write past Pending, no write when unchanged); Staff
  POS-boundary `paymentStatus` both directions; settled-GCash PAID survives
  a pin correction; POS PAID survives Walk-In→Others; kiosk never rewrites
  `paymentStatus`.
- `cd app && npm run check` — 0 errors, 0 warnings, 6 pre-existing hints.
- `cd app && npm run build` — 19 pages clean.
- `node --test "test/site/*.test.mjs"` — **258 pass / 0 fail** (was 256; +tile
  keeps pending, +reference-mismatch error code; map source-shape test
  updated to the new keep-pending behaviour).
- `npm run ci` — see PR checks (`functions`, `rules`, `site` required) plus
  the full local run; emulator e2e (`e2e:order`/`e2e:staff`) exercises the
  same placeOrder/KDS paths against live emulators.
- Independent review loop (fresh reviewer, max thinking): 3 rounds —
  D1 (path-3 correction), D2 (Completed+PAID), D3 (POS-boundary recompute),
  D5/D8 (comments) fixed; D7 (settled-PAID demotion in the D3 fix) fixed and
  re-reviewed; D4/D6 ignored at triage; D9/D10 nits fixed. Final: **SHIP**.
- UI: checkout/map changes are behaviour-only (no visual/copy/layout change);
  app build + typecheck clean, screenshots in the PR Evidence section.

## Prod-gated (not in this change)

No `firestore.rules` edits, no `firebase deploy`. The functions change ships
with the next normal deploy; F2 becomes load-bearing when the GCash tile is
enabled. A `failed-precondition` response for a past-Pending fulfilment
correction is accepted as-is (stored details stay authoritative) — staff edit
such orders from the KDS.
