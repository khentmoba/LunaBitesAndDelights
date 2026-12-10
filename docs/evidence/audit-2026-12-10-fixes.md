# Audit fixes (2026-12-10): GCash kill switch, PIN CAS reset, staff filter semantics, staff CSS externalization

End-to-end validation evidence for the code-addressable findings from the
2026-12-10 bugs / performance / reliability audit. The production-gated
items (composite indexes, TTL overrides, derived-views backfill,
`STAFF_PIN_PEPPER` provisioning) are owner ops steps tracked in
`docs/DEPLOYMENT_STATE.md` §8 and are not part of this change.

## Changes

1. **Legacy PIN-upgrade CAS flag reset** (`functions/src/auth/verify_staff.ts`).
   `applied` is reset as the first line of the transaction callback, so a
   contended retry that early-returns on a rotated hash no longer logs a
   successful upgrade for a write that never landed. Mirrors the D10 pattern
   already in `payments/payment_exceptions.ts`.
2. **GCash kill switch** (`functions/src/util/gcash.ts`,
   `functions/src/orders/place_order.ts`,
   `functions/src/payments/create_checkout.ts`). GCash is dormant (UI tile
   disabled, `PRODUCT.md`), but the server accepted GCash orders and minted
   PayMongo sessions for any direct callable call. The switch
   (`LUNA_GCASH_ENABLED=true` in the functions environment) defaults off;
   both entry points now refuse new GCash work while off. Each gate sits
   after its fast path (review D1): `placeOrder` after the idempotent
   dedupe branch, `createCheckoutSession` after the `alreadyPaid` return,
   so orders minted while the switch was on still dedupe/receipt.
   Webhook/verify settlement is ungated and unaffected.
3. **Staff filter semantics** (`app/src/staff/notes.ts`,
   `app/src/staff/payments.ts`, `app/src/staff/menu-manager.ts`). The
   Notes/Payments/Menu filter bars declared `role="tablist"`/`role="tab"`/
   `aria-selected` with no tabpanels or arrow-key pattern. They now use
   `role="group"` + `aria-pressed` toggle buttons (the KDS type-chip
   pattern). The KDS board keeps its real tab roles.
4. **Staff CSS externalization** (`app/astro.config.mjs`,
   `app/src/layouts/Staff.astro`). `inlineStylesheets` changed from
   `'always'` to `'auto'`: staff documents now link hashed
   `/_astro/*.css` files (1-year immutable hosting cache) instead of
   embedding the same ~77 KB inline CSS in every staff document. Measured
   on `build/app`: staff HTML dropped from 78,564 bytes (77,072 inline CSS,
   98.1%) to ~1,650 bytes with 0 inline `<style>` tags; customer pages
   unchanged in behavior (small bundles still inline under `'auto'`).

## Validation

- `npm run ci` (full local gate, 2026-12-10): **all 14 executed steps PASS**
  — site (type check, lint, build, vuln gate, site tests), functions
  (tsc, lint, unit tests, outdated, vuln gate), rules (Firestore rules
  emulator, derived-views emulator), e2e (order + staff + fees + nav in
  real Chrome). Secret scan skipped locally (linux-only binary; runs in PR
  CI), per `docs/ARCHITECTURE.md`.
- New regression tests:
  - `functions/test/audit_fixes.test.js` — GCash kill switch defaults,
    explicit-true parsing, and gate ordering relative to the dedupe /
    alreadyPaid fast paths.
  - `functions/test/staff_auth.test.js` — CAS flag reset is the first
    statement in the legacy-upgrade transaction callback.
  - `test/site/audit-fixes-round4.test.mjs` — staff filter bars must not
    declare tab semantics without tabpanels; the KDS tab pattern is intact.
- `functions/test/emulator/derived-views.test.js` now runs with
  `LUNA_GCASH_ENABLED=true` passed through `tool/with-java21.mjs --env`
  (`functions/package.json` `test:derived`), because the suite exercises
  the enabled pipeline; the default-off behavior is covered by unit tests.
- Screenshots at 390px / 768px / 1440px of `/staff/` before and after,
  compared with `node tool/png_diff.mjs`: **pixel-identical at all three
  viewports** (the CSS change is delivery-only). After shots are published
  to the `evidence` branch and embedded in the PR.
