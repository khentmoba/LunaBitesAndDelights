# Audit fixes — bugs / performance / reliability round 17 (2026-12-11)

A same-model (Muse Ember 1.1, max thinking) read-only audit of the
Firebase functions backend found no defects in the money paths (pricing,
PayMongo settlement, idempotency fingerprints, Telegram delivery, staff
auth crypto, XSS escaping: all verified sound). Five findings came back;
the three code-fixable ones are fixed here. Two are production-gated ops
steps and are deliberately untouched — they need explicit owner
instruction per `docs/DEPLOYMENT_STATE.md` §8 (AGENTS.md forbids
`firebase deploy` without it):

- **F3 (prod, perf):** the `(kds_orders: status, ts)` composite index is
  declared in `firestore.indexes.json` but not deployed to prod. Until
  `firebase deploy --only firestore:indexes` runs, every KDS poll takes
  the unordered fallback (`limit(2001)`) and reads the whole active
  mirror window per tablet per 20s. Tracked owner step.
- **F4 (prod, perf):** `stats_meta/dailyStats.backfilledAt` is unset in
  prod (backfill not yet run), so dashboard/analytics mounts, the
  lifetime report, and the scheduled daily report fall back to scanning
  `orders` from the first document (bounded: 20 pages × 1,000, projected,
  fails loud past the cap). Fix is the tracked
  `backfill-derived-views` run (dry-run, then `--apply`); no code change.

## Findings fixed

- **F1 (reliability, high):** `placeOrder`'s relaxed-revalidation dedupe
  transaction ended in `.catch(() => null)` with no logging. Any
  infrastructure failure (Firestore unavailable/deadline/contention
  exhaustion) was swallowed and the original strict-validation error
  rethrown. Concrete failure: a first submit committed but the response
  timed out; staff marks an item out of stock; the retry legitimately
  dedupes via the relaxed path, but the dedupe transaction hits a
  transient error → the client sees out-of-stock, syncs the cart, and
  drops the idempotency key (`checkout-submit.ts` cart-refreshed path,
  `clearPending: true`) → the next tap mints a second live order next to
  the committed one. Fix (`functions/src/orders/place_order.ts`): log the
  error and throw `HttpsError('unavailable', …)` — the client keeps its
  pending state for every code outside `failed-precondition`/
  `invalid-argument`, so a later retry with the same key dedupes. Rate
  slots stay charged, matching the main transactional path's
  `unavailable` handling. Proof:
  `functions/test/hardening_baseline.test.js` — "relaxed-revalidation
  dedupe surfaces infrastructure failures as unavailable, never swallows
  them" (structural pin: no `.catch(() => null)` remains, the
  unavailable throw is present).

- **F2 (security, medium):** `placeOrder`, `createCheckoutSession`, and
  `verifyCheckoutPayment` hand-rolled `isStaff` from the ID-token `role`
  claim for rate-limit exemption, staff fees (up to ₱50k/order), POS
  `PAID` status, and order-proof bypass — with no revocation check,
  while every staff-only callable goes through `requireStaffAsync`
  (`security.ts`), which re-verifies with revocation enabled. A
  demoted/deleted staffer whose refresh tokens were revoked kept full
  POS privileges on these three callables until the ID token expired
  (~1h). Fix: extracted `verifySessionNotRevoked` from
  `requireStaffAsync` (identical fallbacks: revoked/deleted → reject;
  Auth blip → warn and proceed on verified claims; no bearer token →
  throttled warn, test seams only) and call it in all three callables
  whenever a staff/admin claim is present. Anonymous/customer callers
  never reach it — no Auth call, no new failure mode. Proof:
  `functions/test/staff_revocation.test.js` — revoked-token rejection,
  live-token acceptance, inconclusive-blip tolerance.

- **F5 (reliability, low):** `ensureStaffSeeded` ran before both login
  paths' rate limiters and its misconfigured branch (empty
  `staff_accounts`, seed flag unset) threw without setting the seed
  cache, so every unauthenticated `verifyStaff` call paid a Firestore
  `limit(1)` read plus an error log before any limiter could engage —
  the flood brake was unreachable exactly in the degraded state. Fix
  (`functions/src/auth/verify_staff.ts`): negative-cache the
  misconfigured verdict per-db (`staffMisconfiguredAtByDb`) for the same
  `SEED_CHECK_TTL_MS`; a warm instance then rejects with zero reads and
  no repeated log lines, and the verdict clears when accounts appear or
  seeding commits. Proof: `functions/test/staff_auth.test.js` —
  "misconfigured verdict is negative-cached: repeat calls throw without
  another read or log line" plus the positive-verdict cache test.

## Validation

- `functions`: `tsc` build PASS, `eslint` PASS,
  `node --test "test/*.test.js"` 371/371 PASS (5 new tests).
- `npm run ci -- --job=site --fast` PASS (Astro type check, promise
  lint, build, storefront tests; 6 steps skipped for fast/local context).
