# Rules narrowing + rate-limit re-key (2026-12-10)

Owner-approved follow-ups to the round-4 audit (PR #164): REL-1 (SEC-02),
REL-2, and REL-02. Branch `t3/fix-rules-prod-ratelimit`.

## Changes

- **`firestore.rules`** — `config` is now get-only for `menuOverrides` /
  `menuPublic` (`list: if false`); the `pasugo_errands`, `pasugo_sessions`,
  and `riders` blocks are deleted (feature removed in `56daf4c`; collections
  verified empty in prod before the deploy). Everything else unchanged.
- **`firestore.indexes.json`** — `paymentExceptions` `expireAt` TTL override
  added (REL-02; the writer already sets `expireAt`, 180-day TTL).
- **`place_order` rate limit** — per-IP ceiling raised 20 → 100 / 5 min, plus
  a new per-IP+phone budget (10 / 5 min) charged after phone validation.
  Distinct customers behind one carrier-NAT IP no longer lock each other out;
  one phone looping orders from one connection still throttles. Both budgets
  are refunded on idempotent dedupe, as before. Keyed by IP+phone (not phone
  alone) so a stranger who knows a customer's number cannot burn that
  customer's budget from another network.
- **Tests** — rules emulator: config get/list/write denial, full pasugo
  denial. `phoneRateKeyPart` normalization + key-scope assertion. TTL tracer
  in `hardening_baseline.test.js` now follows arrow-function record builders
  and transaction-callback scopes (it previously missed the payment-exception
  writer's shape).

## Validation

- `npm run ci` — all 14 executed steps PASS, including the Firestore rules
  emulator tests and emulator E2E (order + staff + fees + nav).
- `node --test functions/test/audit_fixes.test.js` — includes the phone
  normalization and IP+phone key-scope tests.
- `node --test functions/test/hardening_baseline.test.js` — 41/41, including
  the TTL-override coverage test (7 collections = 7 overrides).
- Review loop: round 1 CHANGES — D1 (key scope) fixed with a composition
  assertion, D3 (this evidence file) added, D2 (tracer 2-arg shape) ignored
  per triage (no current impact: equality holds via redundant writers).

## Production deploy (post-merge, owner-approved)

1. `firebase deploy --only firestore:rules,firestore:indexes --project lunaexpress`
2. `npm --prefix functions run check:rules-drift` and `check:indexes-drift` → OK
3. Live probes: unauthenticated `runQuery` on `config` and `pasugo_errands`
   → 403; single-doc `GET config/menuOverrides` → 200.
4. `config/menuPublic` backfill (any staff menu save or Admin-SDK write of
   `buildMenuPublicState`), then probe 200 and confirm the kiosk/storefront
   single-request path in production network traces.

No `firebase deploy` was run from this branch; the deploy happens after merge
so git and production converge in one step.
