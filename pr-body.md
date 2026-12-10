## Summary

A same-model audit found issues across the kiosk, staff, storefront, and auth code; three are owner-gated (rules deploy, prod config backfill, rate-limit/radius calls) and stayed untouched. This PR fixes the eight code-fixable ones.

- **BUG-1** — Map search had no Philippines bias, so "Magallanes" could pin to Cavite and become a real wrong-city delivery. Search now carries a soft PH bias (`countrycodes=ph` + Magallanes viewbox, unbounded, so family elsewhere in PH still works).
- **BUG-2** — Receipt tracker, staff notes, and dashboard/receipt fallback clocks were device-local while the receipt TIME row and Telegram alerts use PHT; a misconfigured tablet showed two different times for one order. All three now render Asia/Manila.
- **BUG-3** — Every checkout `restore()` converted a GCash draft to Cash and cleared pending, discarding the idempotency key; once GCash is enabled, "cancel → resubmit" would place a second order. Conversion now happens only on an actual GCash-page cancellation, and a manual payment-method switch clears pending on change so the next submit mints a fresh key immediately.
- **BUG-4** — Truncating an address at 300 UTF-16 units could split an emoji surrogate pair, leaving a lone surrogate Firestore rejects. New `sliceCodeUnits` (used in checkout submit, draft normalization, geocode, map) always cuts on a code-point boundary.
- **REL-3** — The 30s staff PIN scan cache could accept a just-rotated PIN on a stale instance. After a cache-sourced match the account doc is re-read: a rotated hash or deleted account drops the match, and the token mints from the fresh role/username.
- **REL-6** — A BFCache restore mid-submit re-enabled the checkout form while `placeOrder` was still in flight. `submitInFlight` now guards the reset.
- **PERF-1 (code half)** — The storefront lazy photo peek re-downloaded the full menu doc even when the initial load had just fetched it. The fallback fetch is memoized (the slim photo-less doc is never memoized). The production `config/menuPublic` backfill is an ops step, not in this diff.
- **PERF-2** — The KDS board computed its full snapshot signature, then rebuilt each card's signature again. A per-order signature helper now feeds both; the joined signature is never split back apart (review round 1 caught that a multi-line address would corrupt the slices).

## Evidence

- `npm run ci` — all 14 executed steps PASS, including emulator E2E (order + staff + fees + nav in real Chrome, 73s), astro check 0 errors, lint clean both sides.
- `TZ=America/New_York node --test test/site/audit-fixes-round4.test.mjs` — 4/4 pass: PHT clocks under a foreign timezone, surrogate-safe truncation, draft normalization.
- `node --test functions/test/staff_auth.test.js` — 24/24 pass, including the new `pinAccountHashStale` rotation and fresh-role tests.
- Site suite: 264 pass / 0 fail (a storefront photo regression was caught by `menu-overrides.test.mjs` during the pass and fixed before CI).
- Review loop (same model, max thinking): round 1 CHANGES — D1 (delimiter collision in my first PERF-2 approach) fixed, D2 fixed, D3 ignored per triage with reasons; round 2 SHIP. Post-SHIP nit D4 fixed with triage confirmation.
- Full write-up: [docs/evidence/audit-round4-bug-perf-rel-2026-12-10.md](docs/evidence/audit-round4-bug-perf-rel-2026-12-10.md).
- No visual/layout changes (logic-only `.astro` edits); checkout page verified rendering at all supported viewports:

![checkout, mobile 390px](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-round4-checkout-390.png?raw=true)

![checkout, tablet 768px](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-round4-checkout-768.png?raw=true)

![checkout, desktop 1440px](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-round4-checkout-1440.png?raw=true)

- No `firestore.rules` edits; no deploy.

Proved by: full local CI (14/14 steps incl. emulator E2E in real Chrome) plus new regression tests for the PHT clocks, surrogate truncation, and PIN re-read.

## Merge Danger

Low. All changes are narrow and covered by existing + new tests; CI is green locally. Two deliberate non-changes to flag for the owner, both documented in the evidence file: (1) unauthenticated `config` list and `pasugo_errands` writes still need a rules deploy (explicit owner instruction required); (2) the `config/menuPublic` prod backfill is still pending, so the double-fetch remains until someone saves a staff menu once. Skipped locally: gitleaks secret scan (linux-only; runs in remote CI).
