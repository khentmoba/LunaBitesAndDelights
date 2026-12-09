# Subagent Bug-Audit Fixes Evidence

## Problem

A same-model/max-thinking subagent audit (read-only) reported 5 findings.
Verified against the code in this checkout:

1. **F1 (Medium · reliability) — idempotent retry could duplicate an order
   after a price/fee edit.** `orderPayloadFingerprint` and the
   contact-blanked `orderIdentityFingerprint` both include client item
   prices and fee lines. A committed-but-unacknowledged submit retried
   after staff edited a live price (or a Cash fee) missed every dedupe
   branch, fell through to `validateAndPriceItems` (Price mismatch), and
   the kiosk cleared the idempotency key — so the next tap placed a
   second live order beside the committed one.
2. **F2 (Medium · security) — legacy `pasugo_*`/`riders` rules still live
   in production.** Public `pasugo_errands` list/create, rider
   self-create surface. No client uses these collections.
3. **F3 (Low · reliability) — `paymentExceptions` TTL override missing.**
   Docs accumulate forever; the override is absent from
   `firestore.indexes.json`.
4. **F4 (Low · perf) — `getActiveOrders` scans without a `(status, ts)`
   composite index** (known REL-01).
5. **F5 (Low · docs) — `PRODUCT.md` menu-section list omits Sulit Meals and
   Chicken Poppers**, both live in `app/src/data/menu.ts` at ₱99.

## Fixes applied (code-only PR)

- **F1 — price/fee-insensitive cart fingerprint.**
  `functions/src/orders/place_order.ts`: new exported
  `orderCartFingerprint` (contact blanked, item prices zeroed, fee lines
  dropped; type/paymentMethod/entryType/pin coords/name/variant/quantity
  still pinned). `matchesIdempotentOrder` gains an optional
  `incomingCartHash` param and matches an existing order when the stored
  cart fingerprint equals it (stored prices win; the early-read dedupe and
  the transactional path both pass it). No change to the stored
  `idempotencyHash`, so pre-fix orders dedupe by all three paths.
- **F5 — docs.** `PRODUCT.md:41` now lists Sulit Meals and Chicken
  Poppers. No menu items or prices changed.

## Production-gated findings (not touched here)

F2, F3 and F4 remain tracked in `docs/DEPLOYMENT_STATE.md` §4/§8
(SEC-02, REL-02, REL-01). Per that doc and `AGENTS.md`, `firestore.rules`
and `firestore.indexes.json` edits require explicit owner instruction plus
a coordinated deploy (`firebase deploy --only firestore:rules,firestore:indexes`
and drift re-checks). They are intentionally excluded from this PR so the
rules-drift gate on `main` stays green; the suggested coordinated deploy
window is unchanged.

## Verification

- **Unit (behavior, per `CODING_STANDARDS.md`):**
  `functions/test/payment_reconciliation.test.js` — new test
  "idempotent retry with stale prices or fees still matches the same
  order": stale item price and stale fee amount dedupe; different
  quantity / payment method / pin coordinates do not; omitting the cart
  hash preserves strict behavior. Result: 54/54 pass (after
  `tsc` build).
- **Emulator E2E (real user flow, compiled callable):**
  `npm --prefix functions run test:derived` — new test
  "placeOrder stale-price retry after a live price edit dedupes to the
  committed order": commit at Solo ₱60, edit live override to ₱65, retry
  with the same key and stale ₱60 client price → returns the original
  docId/total (₱60); a fresh key at ₱65 places a new order at ₱65
  (proving the edit took effect). Result: 8/8 pass.
- **Local CI:** `npm run ci` (see PR Evidence for the recorded run).
- **Rebase note:** while this PR waited, `main` gained `d91bcef`, which added
  its own "dedupe after live-menu edits" catch-recovery (rename +
  out-of-stock via relaxed re-canonicalization) inside `placeOrder`. The
  branch was rebased onto it cleanly and the recovery call now also passes
  the cart fingerprint, so a renamed item whose price also moved mid-retry
  dedupes on the third path too. Re-verified after the rebase: unit 54/54,
  emulator derived-views 8/8, full `npm run ci` 14/14 steps pass.
