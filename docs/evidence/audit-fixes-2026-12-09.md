# Audit fixes (2026-12-09)

Code-only fixes for the 2026-12-09 scheduled audit (bugs / performance /
reliability). Prod-gated items stay tracked in `docs/DEPLOYMENT_STATE.md` §8:
SEC-02 legacy rules, staff PIN pepper, KDS composite index, `paymentExceptions`
TTL override, App Check enforcement, GCash enable/retire decision, and the new
R-03 oldest-first expiry bullet.

## Fixes landed in this PR

- **B-01 GCash amount mismatch:** `createCheckoutSession` now rejects a client
  amount that differs from the server-priced food total with
  `failed-precondition` before any PayMongo session exists. The GCash page
  redirects to checkout to review the refreshed total. Helpers:
  `assertClientAmountMatchesServer` in `functions/src/payments/create_checkout.ts`.
- **B-04 scrypt out of transactions:** PIN update and the reset script no
  longer run `verifyPasswordAsync` inside `runTransaction`; the pre-transaction
  scan plus the index-ownership/`pinFingerprint` re-check (throw on match)
  now guard the write.
- **B-05 KDS truncation sentinel:** live query fetches `KDS_LIMIT + 1`;
  truncation only when `docCount > KDS_LIMIT`; the sentinel doc is sliced off
  before mapping so it never renders. Exactly-200 boards no longer show the
  partial banner or keep polling forever.
- **B-06 report timeouts:** `getSalesAnalytics` / `getLifetimeSalesReport`
  staff calls use `timeoutSecs: 60` (reports screen and dashboard).
- **B-07 `getOrderStatus`:** dropped wildcard `cors: true`; empty client IP
  normalizes to the `unknown` bucket like peer callables.
- **B-08/R-06 window-scoped refunds:** `releaseWindowSlot(key, windowMs)`
  skips rolled-over windows; global budgets use
  `releaseWindowSlotIfCurrent` (live window only, counts above 5 held).
- **B-09 POS placeholder phone:** KDS renders `N/A` as plain text; only
  dialable numbers (≥7 digits) get a `tel:` link.
- **B-10 menu chips a11y:** category chips demoted from `tablist`/`tab` to
  `group` + `aria-pressed` buttons (no tab keyboard pattern existed).
- **B-11 dashboard items fallback removed:** trusts `getSalesAnalytics`
  `totalItemsSold`; no more silent undercount from the recent-10 page.
- **P-02 menu slim config:** kiosk menu paints from `config/menuPublic`
  (no base64 photos); custom-item photos load lazily from the full doc.
  Missing slim doc (404) falls back to the full doc during rollout via a
  `__missingDoc` sentinel (never throws into the page); verified-empty slim
  docs are trusted without a double read.
- **P-03 SW asset cap:** kiosk SW asset budget 160 → 260, cache name bumped
  to `luna-kiosk-v3`.
- **P-06 dead images deleted:** unreferenced `burger_patty`, `shawarma_*`,
  `leche_flan` webp/avif duplicates removed (`pink_wash.jpg` kept: named in
  `PRODUCT.md`/`DESIGN.md`).
- **P-07 negative caches:** `isDailyStatsBackfilled` caches `false` for 30s;
  slim-config empty reads no longer double-fetch on cached loads.
- **P-08 image probe:** menu-manager rejects oversized rasters via
  `createImageBitmap` dimensions before full decode, with `<img>` fallback.
- **R-02 gitleaks in CI:** pinned gitleaks step in `pr-checks.yml` (site job);
  `tool/ci-local.mjs` skips the Linux-only binary on Windows.
- **R-03 expiry sweep:** stays on the single-field `in` query (no composite
  index deployed); oldest-first draining tracked as prod-gated in
  `docs/DEPLOYMENT_STATE.md` §8.
- **R-05 claim invariant:** `TELEGRAM_DELIVERY_BUDGET_MS` <
  `TELEGRAM_SEND_TIMEOUT_SECONDS` < `TELEGRAM_CLAIM_TTL_MS` documented in one
  place.
- **R-07 SW offline shell:** precaches `/kiosk/` and `/kiosk/menu/` as
  navigation fallbacks instead of `Response.error()`.
- **R-08 permanent-failure sentinel:** permanent Telegram drops log an
  `ERROR` with a `dropped_log_only` sentinel for log-based alerting; KDS
  retry surface already exists for order alerts.

## Validation

- `npm run ci` — all 14 executed steps pass (gitleaks step is Linux-only
  locally and runs in CI; PR proof step needs PR context).
- `npm --prefix functions test` — 266 tests pass.
- `node --test "test/site/*.test.mjs"` — 247 tests pass (subset re-run after
  the D4 sentinel rework: audit-fixes/file-refs/staff green).
- `npm run e2e` — order, staff, fees, nav suites pass against the Firebase
  emulators (fees initially failed on the D4 404 console error; fixed by the
  sentinel probe and re-verified).
- Review loop: round 1 CHANGES (D1 inverted guard, D2 undeployed index, D3/D4
  shoulds) → triage (D5/D6 ignored) → round 2 SHIP. D9 doc fix applied after
  SHIP (docs only, no behavior change); D7/D8/D10 nits left as follow-ups.
