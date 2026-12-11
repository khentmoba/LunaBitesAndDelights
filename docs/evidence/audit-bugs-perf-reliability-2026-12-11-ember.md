# Audit fixes — 2026-12-11 (max-thinking review round)

A fresh read-only review (Muse Ember 1.1, max thinking) found no high-severity defects: the checkout is heavily hardened. Three low-severity items were fixed in code; two owner-gated production items were left untouched (see below).

## Fixed

1. **KDS display guards** (`app/src/staff/kds-data.ts`): `qtyOf` now returns `1` for non-finite or non-positive quantities instead of rendering `NaNx`/`0x`; `numText` coerces via `Number()` and returns `'0'` for non-finite values (including string `"NaN"` totals) instead of painting `₱NaN`. `dispatchNote` now routes quantities through `qtyOf`. Display-only; `placeOrder` only ever stores quantities 1–99, so a stored non-positive value can only be corrupt data.
2. **Map search clear button** (`app/src/pages/kiosk/map.astro`): `.mp-search__clear` 40px → 44px touch target, matching the 44px baseline used by category chips and steppers.
3. **Receipt poller deadline** (`app/src/kiosk/receipt-status.ts`): client deadline 30s → 60s, aligning with the 120s server timeout instead of aborting mid-flight on cold instances. The matching comment in `functions/src/orders/order_status.ts` was updated (comment-only).
4. **Checkout spinner** (`app/src/pages/kiosk/checkout.astro`): added `role="img"` so the `aria-label` on the bare spinner span is announced.

Tests: new KDS guard cases in `test/site/staff.test.mjs` (`qtyOf` NaN/0/negative/string/fractional, `numText` NaN/Infinity/string coercion, dispatch-note quantity), and the poller deadline pin updated 30 → 60 in `test/site/audit-fixes.test.mjs`.

## Deliberately NOT fixed (owner-gated production steps)

- **App Check enforcement** (`enforceAppCheck: true`): stays OFF per `docs/DEPLOYMENT_STATE.md` §3/§8 until Firebase Console token metrics confirm zero legitimate drops. Code-only enablement can lock out shoppers behind carrier NATs.
- **Staff PIN pepper** (`STAFF_PIN_PEPPER`): declared in `functions/src/secrets.ts` but unbound. Provisioning the secret must precede binding (firebase-tools validates bound secrets at deploy time and the merge workflow auto-deploys functions). See `docs/DEPLOYMENT_STATE.md` §1/§8 for the exact sequence.

## Validation

- `npm run ci` — all 15 executed steps PASS, exit 0 (functions build + 379 unit tests, app typecheck + build, 321 site tests, emulator rules/derived-views tests, E2E order+staff+fees+nav in real Chrome). Run at base `fe0c410` + working-tree changes; the follow-up review nits (numText string coercion, server comment) were re-validated with `node --test` (321/321) and `npm --prefix functions run build` after the fix.
- Review loop (Muse Ember 1.1, max thinking): round 1 verdict SHIP with two nits; triage marked D1 must-fix (fixed) and D2 ignorable (fixed anyway, comment-only, since this change made the comment stale).
- UI: map picker captured at 390px and 768px (`tool/screenshot.mjs --serve build/app`); published to the `evidence` branch and embedded in the PR.
