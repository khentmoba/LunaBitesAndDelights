# Evidence — 2026-12-13 audit fixes (B1/B2/B3/P1)

Scheduled-task audit (one Muse Ember 1.1 subagent at max thinking) scanned
`functions/src/` and the main frontend surfaces. Headline: no critical or
high-severity defects; the four remaining genuine issues below were verified
in code by the parent agent and fixed.

## What changed

- **B1 Checkout creation lease too short** (`functions/src/payments/create_checkout.ts`):
  `CHECKOUT_CREATE_LEASE_MS` 15s → 60s. The 15s lease could lapse during the
  worst-case create leg (10s PayMongo POST timeout + persist transaction
  retries), letting a second caller re-claim and mint a duplicate/orphaned
  PayMongo session. 60s ≪ the 45-minute reuse window. Currently dormant
  behind `LUNA_GCASH_ENABLED`; must land before GCash is enabled.
  Regression test: second claim at +16s is still `in_flight`
  (`functions/test/payment_reconciliation.test.js`).
- **B2 Already-paid persist leaked the lease** (`create_checkout.ts`): the
  already-paid branch of `persistCheckoutSession` returned without clearing
  `checkoutCreatingAt`, and the caller returns success so the catch-only
  release never ran — a fast retry hit spurious `in_flight`. Now clears the
  lease like both other persist branches. Regression test in the same file.
- **B3 Stale storefront photo mirror** (`app/src/storefront/home-overrides.js`):
  the session photo mirror was keyed by bare custom-item IDs, so a same-id
  photo replacement served the old photo for up to 10 minutes. Rows now carry
  `data-photo-updated`/`data-photo-has` from the slim doc (which keeps
  `updatedAt`) and the mirror key is `id@updatedAt:hasImage`, same scheme as
  the kiosk. Behavioral test extended in `test/site/menu-overrides.test.mjs`
  (third page load with newer `updatedAt` must bypass the warm mirror).
- **P1 Backfill fingerprint over-read** (`functions/scripts/backfill-derived-views.js`):
  `fingerprintOrders` now projects with `.select()` (name only); the
  fingerprint consumes only `id` + `updateTime` (document metadata,
  unaffected by projection). The REL-03 fake query stubs gained `select()`;
  a new emulator test pins `updateTime` surviving projection
  (`functions/test/emulator/derived-views.test.js`, `test:derived`).

## Validation

- `npm run ci` (full): **15/15 executed steps PASS** — functions build,
  lint, unit tests; site typecheck, lint, build, tests (incl. the extended
  B3 three-load storefront test); rules emulator; derived-views emulator;
  e2e order+staff+fees+nav in real Chrome.
- `npm run test:derived` (functions): **9/9 PASS** on the emulators,
  including the new P1 projection pin and the backfill end-to-end flow.
- Pixel proof (storefront `/`, headless Chrome via `tool/screenshot.mjs`,
  before/after with `tool/png_diff.mjs`): 390/768/1440 identical; 320 differs
  by 7px of text-antialiasing jitter in the hero copy — expected, since B3
  only affects the lazy photo mirror, not first render. Shots published to
  the `evidence` branch and embedded in the PR body.

## Review loop

Round 1 (fresh Muse Ember 1.1 #max reviewer): **VERDICT: SHIP** with two
nits. Triage (same model): both IGNORE — D1: residual staleness bounded by
the pre-existing 120s slim cache (B3 still cuts 600s → ≤120s); D2:
unconditional lease clear only misfires after the >60s expiry B1 prevents,
mirroring the two pre-existing unconditional clears.
