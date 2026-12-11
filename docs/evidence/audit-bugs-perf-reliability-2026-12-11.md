# Audit fixes — bugs / performance / reliability round (2026-12-11)

A same-model (Muse Ember 1.1, max thinking) read-only audit found no
critical code defects in the money paths (order placement, PayMongo
settlement, webhook handling, staff auth, notification delivery are
fail-closed and idempotent). This change fixes every code-fixable
finding. Production-gated items are deliberately untouched — they need
explicit owner instruction per `docs/DEPLOYMENT_STATE.md` §8 (AGENTS.md
forbids `firebase deploy` / rules edits without it):

- **H1 (deploy):** composite indexes + TTLs in `firestore.indexes.json`
  are not live in prod yet, and the derived-views / payment-exception
  backfills have not run. Until then the analytics/KDS/report paths pay
  bounded full-collection fallback scans. Code-side mitigation landed
  here (projection, below); the deploy itself stays owner-gated.
- **H2 (secret):** `STAFF_PIN_PEPPER` is declared but unprovisioned, so
  `staff_pin_index` IDs remain unsalted SHA-256 over a ≤10⁸ PIN space.
  Provision the secret → bind `secrets: [staffPinPepper]` → deploy.
- **H3 (config):** App Check enforcement is still off on the five public
  callables (documented hold pending Console token metrics).
- **M2 (flag only):** `firestore.rules` `isStaff()` has no
  revocation/`auth_time` guard, so a revoked staffer keeps the KDS live
  read until token expiry (~1h). Rules are prod-gated.

## Findings fixed

- **M1 (reliability):** staff mutation clients used a 60s deadline
  against 120s server timeouts, so a cold-instance save could commit
  server-side at 61–120s while the client reported failure. All staff
  call sites feeding 120s callables now use 150s (client outlives
  server), including positional-arg callers the `timeoutSecs:` grep
  misses (`login.ts` verifyStaff) and the exactly-equal `retryAlert`
  120s race. Proof: `test/site/staff.test.mjs` retryAlert pin updated
  120 → 150; `npm run e2e` staff flows pass.
- **M3 (performance/cost):** the scheduled daily report retried the
  expensive aggregation up to 6× when the pre-backfill fallback scan
  exceeded its cap (`failed-precondition`). `runDailySalesReport` now
  treats that specific error as non-retryable (loud log, no throw, no
  lease write). Proof: `functions/test/audit_fixes.test.js` —
  "treats the fallback scan-cap failure as non-retryable".
- **H1 code-side (performance):** `scanOrdersForDate` and the lifetime
  fallback now `.select(...)` only the fields the contribution path
  reads (`FALLBACK_ORDER_FIELDS`, exported once from `daily_stats.ts`)
  instead of pulling full order docs. The KDS fallback deliberately
  stays unprojected (it renders full docs). Proof:
  `functions/test/hardening_baseline.test.js` pins the projection list.
- **M4 (reliability):** service-worker cache-bump discipline was
  comment-only. `tool/check-sw-cache-bump.mjs` + a site-job CI step
  fail any diff that touches unhashed worker-served assets
  (`kiosk/fonts`, `kiosk/images`, `img`, `staff`) without also touching
  a worker in the same PR. Proof: `test/site/service-worker-cache.test.mjs`
  (4 tests); CLI verified fail/pass both ways.
- **M5 (performance):** `fetchPublicMenuConfig` with `bypassCache`
  re-probed the slim doc on every checkout price-mismatch recovery,
  re-downloading the ~900KB full photo doc while the slim doc was
  unwritten. Bypass now honors the slim-doc 404 negative cache (the
  full doc is still fetched fresh). Proof:
  `test/site/menu-overrides.test.mjs` negative-cache test updated to
  the new contract.
- **L1 (reliability):** `requireStaffAsync` silently proceeded on
  claims when no bearer token was present. It now warns (throttled,
  10-min window) so a framework/proxy change that drops the header
  surfaces instead of quietly skipping the revocation check. Proof:
  `functions/test/staff_revocation.test.js`.
- **L2 (performance):** authentic-but-stale webhook deliveries forced a
  durable `paymentExceptions` write before any rate limiting. The
  fixed-window limiter now runs right after HMAC verification (invalid
  signatures still bypass it). Proof:
  `functions/test/payment_reconciliation.test.js` — throttled stale →
  429 with zero writes; under-limit stale paid → 401 with the durable
  row intact.
- **L3 (reliability/UX):** KDS print-slip cleanup only fired on
  `afterprint`/media change, leaving the board hidden up to 60s when
  print was cancelled in engines without those events. Window `focus`
  return now also cleans up. Verified by the staff e2e ticket flow.
- **L4 (hygiene):** the GCash page sent client `items` the server
  deliberately ignores (it re-prices from the persisted order). Dropped
  from the `createCheckoutSession` call.

## Review loop (3 rounds, Muse Ember 1.1 max, T3 delegates)

- Round 1: CHANGES — D1 (should: 11 more 60s sites) fixed; D2 (nit:
  SW guard presence-only) ignored per triage; D3 (nit: duplicated
  projection list) fixed anyway.
- Round 2: CHANGES — D4 (should: positional-60 login + 120s retryAlert
  race) fixed; D5 (nit: stale 60s comments) and D6 (nit: webhook
  ordering unpinned) fixed; triage marked all three must-fix.
- Round 3: SHIP — D4/D6 resolved; D5 left three comment instances,
  fixed comment-only after SHIP (no new round needed).
- Diff grew only by the review fixes (deadlines/comments/test pin).

## Checks run (this change)

- `npm run ci -- --fast --no-evidence` (all jobs): functions 366/366,
  rules emulator, derived-views emulator, site (Astro check, lint,
  build, 304 storefront tests), e2e order+staff+fees+nav — all green
  except one intentional pin (retryAlert 120 → 150), updated and
  re-verified (staff suite 90/90).
- `npm --prefix functions test`: 366 pass, 0 fail.
- `node --test test/site/*.test.mjs`: 304 pass, 0 fail.
- SW guard CLI: asset-only diff exits 1; asset+bump and code-only
  diffs exit 0.
- Screenshots: staff sign-in/console at 390px, 768px, 1440px (published
  to the `evidence` branch; URLs in the PR body). Staff UI is
  visually unchanged by this diff (behavior-only: deadlines, print
  cleanup); the captures prove the built app still renders.
