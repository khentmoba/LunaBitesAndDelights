# Audit fixes — bugs / performance / reliability round (2026-12-10)

Same-model (Muse Ember 1.1, max thinking) read-only audit found no P0.
This change fixes every code-fixable finding. Production-gated items
(legacy `pasugo_*`/`riders` rules, composite `(status, ts)` index,
`paymentExceptions` TTL override, oldest-first unpaid-expiry drain) are
deliberately untouched — they need coordinated `firebase deploy` with
explicit owner instruction per `docs/DEPLOYMENT_STATE.md` §8.

## Findings fixed

- **P2-1 (bug):** dashboard-resolved payment exceptions painted OPEN in the
  Payments RESOLVED cache (dashboard tile lacked `status`, so
  `renderExceptionCard` showed "Needs review" + a live resolve button).
  `resolvedExceptionForCache()` now emits the full Payments shape with
  `status: 'RESOLVED'`; RESOLVED prepend and ALL/RESOLVED flips use it.
  Proof: `test/site/staff.test.mjs` — "dashboard-resolved exception enters
  the Payments RESOLVED cache with a RESOLVED status".
- **P2-2 (reliability):** `updateOrderStatus`, `updateOrderFees`,
  `updateFeedbackStatus` used callFn's 15s default against 60s-default
  server callables; a landed write reported failure on cold instances.
  All three now pass `timeoutSecs: 60` (same pattern as menu-manager).
- **P2-3 (reliability):** paid-but-unattached checkout reuse threw
  `failed-precondition`, which gcash.astro treated as "menu moved" and
  discarded `PENDING` — resubmit minted a second live order while paid
  money sat in the exception queue. `reconcilePaidCheckoutSession` now
  returns `{ reconciled, paymentReview }`; the handler returns
  `{ success: true, alreadyPaid: false, paymentReview: true }` instead of
  throwing. gcash.astro keeps PENDING/DRAFT, shows a "Payment received —
  confirming" state, and locks cancel/back (`paymentReview` flag) so the
  handoff cannot be discarded from the review screen.
  Proof: `functions/test/payment_reconciliation.test.js` (mismatch →
  `paymentReview: true`); `test/site/kiosk.test.mjs` structural pin.
- **P2-4 (performance):** menu-config cache held one endpoint slot, so
  slim+full fetches evicted each other every refresh. Cache, in-flight,
  and fetch-seq are now per-endpoint `Map`s.
  Proof: `test/site/menu-overrides.test.mjs` — "caches slim and full
  endpoints independently".
- **P3-1 (performance):** storefront custom-photo peek downloaded the full
  ~900KB menu doc on every page load. Fetched photos are mirrored in
  `sessionStorage` (`luna.storefront.photos`, 10-min TTL, keyed by pending
  ids); a mirror hit short-circuits only when every pending id applied,
  and writes happen only when every pending id resolved (no partial
  mirrors). The merge also populates `cachedFullDoc` (previously never
  assigned) from origin/main's fetch-sharing change.
  Proof: `test/site/menu-overrides.test.mjs` lazy-photos test — second
  page load peaks with 0 full-doc fetches.
- **P3-2 (latent bug):** `sync-menu-catalog` emitted variant-price maps
  only for multi-price items; an equal-price variant item would skip label
  validation. Generator now emits for every non-multi variant item
  (provably a no-op for today's menu — `npm run sync:menu` produces zero
  diff). Proof: `test/site/price-parity.test.mjs` strengthened to require
  a pin for every non-multi variant item.
- **P3-4 (performance):** geo caches had no TTL and insertion-order (not
  LRU) eviction. Entries now carry a 10-min expiry and true-LRU reinsert
  on hit. Proof: `test/site/kiosk.test.mjs` — "geo lookups cache with a TTL
  and true-LRU eviction".

## Test-style migration (P2-7, partial)

Migrated the behavior-critical KDS scan-budget assertions in
`functions/test/hardening_baseline.test.js` from source regexes to the
compiled `pageSizeForActiveOrders`/`MAX_SCAN_DOCS` helpers (constant pin
kept structural). Remaining regex tests are structural invariants or
minified classic scripts covered by JSDOM behavior tests; bulk migration
left as follow-up.

## Review loop

Two rounds, same model at max thinking. Round 1: SHIP + 7 nits
(D1 partial-mirror guard, D4 dead throw, D5 review-state cancel lock —
fixed; D2/D3/D6/D7 ignored with evidence). Round 2: SHIP; D1/D4/D5
resolved, D8 (defense-in-depth mirror count) ignored — unreachable via
the writer, tampered storage only.

## Validation

- `npm run ci -- --fast` — all 11 executed steps pass (functions + app
  typecheck, lint, build, 293 functions unit tests, 273 site tests,
  Firestore rules emulator tests, derived-views emulator tests, E2E
  order+staff+fees+nav flows). Skipped: gitleaks (Linux-only, runs in CI),
  `--fast` network steps, PR-proof step (needs PR context).
- `npm run sync:menu` — zero diff (P3-2 is a no-op for the current menu).

## Not done (production-gated)

- P1-1 legacy `pasugo_*`/`riders` rules deletion (`firestore.rules`).
- P2-5 composite `(status, ts)` index + KDS query switch.
- P2-6 `paymentExceptions/expireAt` TTL `fieldOverrides` entry.
- P3-3 oldest-first unpaid-expiry drain (composite index first).
  All per `docs/DEPLOYMENT_STATE.md` §8: index/rules deploys must be
  coordinated with the owner; adding them to the repo alone would fail
  the indexes-drift gate on `main`.
