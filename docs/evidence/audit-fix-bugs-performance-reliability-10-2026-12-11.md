# Audit fixes — run 2026-12-11 (branch `t3/fix-bugs-performance-reliability-10`)

Source: read-only audit subagent (Muse Ember 1.1, max thinking) over `app/`, `functions/`,
`tool/`, `test/`, Firebase config/rules. Verdict: no critical or high findings — money
math, server-authoritative pricing, idempotency, PayMongo settlement, staff PIN auth,
XSS escaping, and listener/timer cleanup all checked clean. One latent code bug fixed
here; the remaining findings are production-gated operations or owner decisions
(unchanged, per `docs/DEPLOYMENT_STATE.md` §8 and `AGENTS.md`).

## Fix

1. **[low][bug] `priceOf()` returned ₱0 for named multi-select variants** (`app/src/data/menu.ts:819`)
   - Multi-select flavour variants are all priced 0 (the item base price carries the
     line), so `priceOf('f3', 'Cheese')` silently returned 0 instead of throwing.
     Verified by execution before the fix: `priceOf('f3','Cheese') === 0`,
     `priceOf('f4','Cheese') === 0`.
   - No current caller triggers it: the only production caller
     (`app/src/data/storefront-menu.ts:27`) passes bare ids for multi-select items,
     and server pricing re-prices from the catalog regardless. Latent
     display-footgun only (a future storefront row naming a flavour would have
     rendered ₱0 for Large Fries).
   - Fix: when a variant is named on an `allowMultiSelect` item, throw
     (`f3 is multi-select; price depends on the chosen flavours`), mirroring the
     existing "name a variant" throw. The bare base price of a multi-select item
     still returns `item.price` (e.g. `priceOf('f3') === 75`).
   - Tests: `test/site/menu.test.mjs` asserts both throws and the bare base price.

## Deliberately not changed (production-gated / owner decisions)

- **F1 [medium][reliability]** Declared Firestore indexes + TTL overrides not live in
  prod; bounded fallbacks carry the load and TTL collections grow unbounded until
  `firebase deploy --only firestore:indexes` runs (owner instruction required).
- **F2 [medium][performance]** Derived-views backfill not run in prod; lifetime/daily
  reports pay fallback scans until `backfill-derived-views.js --apply` runs (owner ops).
- **F3 [medium][bug]** Revoked/demoted staff tokens stay valid ~1 hour (no
  `auth_time`/revocation check in `requireStaff` or `isStaff()`). Tracked owner
  decision (`DEPLOYMENT_STATE.md` §8 A5); `firestore.rules` must not be edited
  without explicit owner instruction.
- **F4 [low][bug]** `enforceAppCheck` off on five public callables. Deliberate and
  documented (`DEPLOYMENT_STATE.md` §3/SEC-04) until Console token metrics are clean.
- **F5 [low][performance]** Missing-status payment-exception scan (≤2,000 reads per
  report) until the status backfill runs and a follow-up dry-run reports
  `missingStatusFound: 0` (DEPLOYMENT_STATE §8 A3). Scan must not be deleted before
  the clean dry-run.

## Verification

- Reproduction before fix: `priceOf('f3','Cheese') === 0`; after fix it throws
  `f3 is multi-select; price depends on the chosen flavours`, `priceOf('f3') === 75`,
  `priceOf('s1','Solo') === 60` unchanged.
- `node --test test/site/menu.test.mjs test/site/price-parity.test.mjs` → 10/10 pass.
- `npm run ci` → all 14 executed steps PASS (functions build/lint/unit, app
  typecheck/lint/build/storefront tests, rules emulator, derived-views emulator,
  real-Chrome E2E order+staff+fees+nav); 10 honest skips (linux-only / PR-context).
- Review loop: round 1 SHIP, no findings (fresh max-thinking reviewer; verified the
  full class — all five `allowMultiSelect` items and every `price: 0` variant).
