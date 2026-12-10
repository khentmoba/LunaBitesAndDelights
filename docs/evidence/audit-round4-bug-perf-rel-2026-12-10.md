# Audit round 4 — bugs, performance, reliability (2026-12-10)

Same-model (Magpie / Muse Ember 1.1, max thinking) read-only audit of the
whole codebase, then fixes. Diff: 16 files, +228/−55.

## Findings fixed

- **BUG-1** `app/src/kiosk/geo.ts` — Nominatim search had no Philippines bias;
  "Magallanes" could pin to Cavite. Added soft bias
  `countrycodes=ph&viewbox=125.2,9.4,125.9,8.7` (no `bounded=1`).
- **BUG-2** `receipt-status.ts`, `staff/notes.ts`, `order.ts:localStamp` —
  three customer/staff clocks were device-local while receipts/Telegram use
  PHT. All three now render `Asia/Manila`. Regression tests in
  `test/site/audit-fixes-round4.test.mjs` run under `TZ=America/New_York`.
- **BUG-3** `checkout.astro` — every `restore()` converted a GCash draft to
  Cash and cleared pending, discarding the idempotency key; a future
  "cancel → resubmit GCash" would mint a second order. Conversion now happens
  only when the GCash page flagged `gcashCancelled`. Also fixed in review:
  manual payment-method switch clears pending on actual change (ex-D2).
- **BUG-4** `order.ts:sliceCodeUnits` — `address.slice(0,300)` could split a
  surrogate pair at exactly 300 units, leaving a lone surrogate Firestore
  rejects. Used in `checkout-submit.ts`, `handoff.ts` (`strOr`), `geo.ts`,
  `map.astro`. Tests cover the 299-char + emoji case.
- **REL-3** `functions/src/auth/verify_staff.ts` — scan-cache (30s TTL) could
  accept a just-rotated PIN on a stale instance. After a cache-sourced match
  the account doc is re-read; hash rotation or deletion drops the match, and
  the fresh data (current role/username) is used for token minting. Unit
  test in `functions/test/staff_auth.test.js`.
- **REL-6** `checkout.astro` — BFCache `restore()` reset `loading` mid-submit.
  `submitInFlight` guards the reset; the submit's `finally` clears it.
- **PERF-1 (code half)** `app/src/storefront/home-overrides.js` — lazy photo
  peek re-downloaded the full menu doc the initial load may already have
  fetched. The fallback-fetch result is memoized (`cachedFullDoc`); the slim
  doc is never memoized (it lacks photo bytes — caught by
  `menu-overrides.test.mjs`). The prod backfill of `config/menuPublic` is an
  ops step, not in this diff (see below).
- **PERF-2** `kds-data.ts` / `kds-feed.ts` / `kds-view.ts` / `kds.ts` — board
  signature was computed in full, then rebuilt per card. Extracted
  `kdsOrderSignature`; `publish()` builds per-card keys from it and
  `kdsCardCacheKey` reuses them (with the old full-signature fallback).
  Review round 1 caught that slicing the `'\n'`-joined board signature is
  unsafe for multi-line addresses — fixed by never splitting.

## Not in this diff (owner-gated, documented)

- **REL-1** `firestore.rules` — public `list` on `config` and live
  `pasugo_errands` list/create (audit-verified unauthenticated HTTP 200).
  Narrowing + pasugo removal needs an explicit owner instruction and a
  coordinated `firestore:rules,firestore:indexes` deploy.
- **PERF-1 (ops half)** — `config/menuPublic` missing in prod (404 verified):
  write it once (any staff menu save, or an Admin-SDK backfill), then the
  probe costs one request instead of two sequential + 75 KB.
- **REL-2 / REL-4** — per-IP rate-limit posture and delivery-radius
  enforcement are product calls; left to the owner.

## Validation

- `npm run ci` — all 14 executed steps PASS (tsc, astro check 0 errors,
  promise-lint both sides, app build, vuln gates, functions unit tests,
  site tests 264 pass, rules emulator tests, derived-views emulator tests,
  E2E order+staff+fees+nav in real Chrome, 73s).
- `TZ=America/New_York node --test test/site/audit-fixes-round4.test.mjs` —
  4/4 pass (PHT clocks, surrogate-safe truncation, draft normalization).
- `node --test functions/test/staff_auth.test.js` — 24/24 pass (incl.
  `pinAccountHashStale` rotation + fresh-role tests).
- Review loop (same model, max): round 1 CHANGES (D1 should fixed, D2 nit
  fixed, D3 ignored per triage); round 2 SHIP. Post-SHIP D4 nit fixed with
  triage confirmation.

No UI changes: no screenshots required. No `firestore.rules` edits, no
`firebase deploy`.
