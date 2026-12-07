# Audit fixes — kiosk error-recovery paths (2026-12-08)

Source: a read-only DeepSeek (max thinking) subagent audit of the repo at
`e26f882` (#139), reporting 7 findings (0 P0/P1, 3 P2, 4 P3), each verified in
code before fixing. This doc is the concrete end-to-end validation record for
the fixes; UI screenshots are published on the `evidence` branch (URLs in the
PR body).

## Findings and fixes

| # | Sev | Finding | Fix |
|---|-----|---------|-----|
| 1 | P2 | A failed menu-config refresh was indistinguishable from an empty config, so a price mismatch during a network failure wiped the customer's cart (`checkout-submit.ts`, `menu-overrides.ts`) | The submit pipeline now fetches with `throwOnError` and treats `null`/throw as *unverified*: unverified price mismatches return a retry that preserves the cart and pending idempotency state. Only a verified mismatch resets the cart; a verified price change resyncs in place. |
| 2 | P2 | Re-confirming the delivery map always discarded `idempotencyKey`/`pendingCart`, so a retry after a timed-out-but-committed submit could create a duplicate order (`map.astro`) | New pure helper `isSamePinnedLocation` (`handoff.ts`): re-confirming the same pin keeps all pending state; only a genuinely moved pin (new destination, would conflict server-side anyway) clears it. |
| 3 | P2 | Menu-config failures were silent — kiosk pages showed built-in prices / sold out-of-stock items that the server then rejected (`menu-overrides.ts` consumers) | Kiosk menu and cart now fetch with `throwOnError` and show a persistent butter/ink warning ("Live prices unavailable — prices may be outdated. Please refresh…") on failure. Verified-empty configs still paint base prices with no warning. |
| 4 | P3 | GCash checkout sessions also offered PayMaya, so a Maya payment could settle an order recorded as GCash (`functions/src/payments/create_checkout.ts`) | `payment_method_types: ['gcash']`. URL host allowlist unchanged. Dormant while the GCash tile is disabled. |
| 5 | P3 | The required CI `e2e` job ran only `order staff`; the `fees` and `nav` suites could regress behind a green PR (`.github/workflows/pr-checks.yml`) | Gate now runs every suite in one emulator boot (`npm run e2e`, whose defaults are order/staff/fees/nav — the post-rebase form from #142); job timeout 30 → 45 minutes. `ci-local` site test pins the new step. |
| 6 | P3 | The cart list rebuild destroyed the focused stepper button on every quantity change (`cart.astro`) | `render()` remembers the focused row/step and restores focus to the equivalent button after rebuilding (nearest surviving row if the line was removed; − button if + is disabled at 99). |
| 7 | P3 | The receipt self-destructed after 2 idle minutes, taking the customer's order number/status with it (`receipt.astro`) | Customer (Pickup/Delivery) receipts get a 30-minute idle window; Walk-In receipts on the shared shop kiosk keep the default 2-minute reset. Backgrounding already paused the timer. |

Decisions taken where the audit left a choice:

- **Verified-empty still resets (#1):** a loaded-but-empty config is *verified*
  (successful fetch/404), so a price mismatch against it is genuine catalog
  drift and the reset recovery remains correct there.
- **Moved pin clears pending (#2):** the server fingerprint includes
  address/lat/lng, so reusing the key after moving the pin would conflict;
  clearing is the honest "new destination" semantics.
- **Walk-In receipt keeps 2 minutes (#7):** the shared-kiosk reset is the
  point of that surface; the data-loss concern is the customer's own phone.

## Validation (all run locally on this branch, 2026-12-08)

| Check | Result |
|---|---|
| `npm run test:site` | **210 pass / 0 fail** on the rebased base (201 before the #141/#142 rebase; new coverage includes unverified/verified mismatch behaviour, verified price resync, `isSamePinnedLocation`, and source guards for the #2–#7 page fixes) |
| `npm --prefix app run check` | 0 errors, 0 warnings, 3 hints (unchanged baseline) |
| `npm --prefix app run build` | 19 pages built, no errors |
| `npm --prefix functions run build` + `npm --prefix functions test` | **240 pass / 0 fail** on the rebased base (232 before the rebase) |
| `npm run e2e` (one emulator boot, real Chrome) | **PASS order (8.3s), staff (12.3s), fees (15.5s), nav (21.5s)** — the exact step the CI gate now runs |
| Screenshots (static `build/app`) | Normal-state menu/cart at 390/768/1440 captured; before/after `png_diff` on menu-390/1440 and cart-390/1440 reports **identical pixels** (an initial 3px menu-390 capture flake disappeared on recapture). Warning-state captures (config fetch blocked, cart seeded) show the new banner on menu (390 + 1440) and cart (390) with no layout breakage. |
| Impeccable detector (`detect --json` on the 4 changed pages) | 1 warning, pre-existing and untouched by this diff: `.section__head` border-bottom on a rounded element in `menu.astro` (present in HEAD). No finding on the new banner (ink on butter, full-width rule, no radius). |

Notes / not re-checked here (unchanged from the audit's stated limits):
production Firestore state (`stats_meta` backfill), PayMongo sandbox
round-trip (GCash tile disabled), and live rules/index drift checks still need
production credentials; none of the fixes touch those paths.
