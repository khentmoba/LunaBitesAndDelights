# Audit fixes validation — bug / performance / reliability audit (2026-12-10)

End-to-end validation evidence for the `t3/audit-fix-bugs-performance-reliability` branch.

## What changed

- **H1 (reliability):** `paymentExceptions` had no reader anywhere — verified PayMongo money that could not attach to an order was persisted and forgotten. Added staff-only `getPaymentExceptions` (`functions/src/payments/payment_exceptions.ts`, exported from `functions/src/index.ts`; it reads no secret so a PayMongo secret outage cannot take the reader down): bounded (`100`), OPEN by default, newest-first, with a bounded scan fallback when the composite index is absent. The TTL `fieldOverrides` entry is deliberately NOT in this PR — adding it without a coordinated deploy fails the indexes-drift gate on `main` (see `docs/DEPLOYMENT_STATE.md` §8, REL-02).
- **H2 (reliability):** `updateStaffPin` was deployed and smoke-tested but had no UI caller, so the 6-digit PIN upgrade path was unreachable. Added a "Change PIN" quick action + dialog on the staff dashboard (`app/src/staff/dashboard.ts`) calling `updateStaffPin` with current-password verification and client-side `6–8` digit + confirm checks. Also exported `NEW_PIN_RE` from `verify_staff.ts` and made the ops reset script share it, so a 4-digit PIN can no longer be set below the policy floor.
- **M1 (reliability):** Storefront JSON-LD prices were hand-duplicated with no drift guard. `test/site/price-parity.test.mjs` now parses both `application/ld+json` blocks, collects every `Offer.price` and the `priceRange` bounds, and asserts them against `menu.ts` line prices. Verified on current data: no pre-existing drift (all prices in parity).
- **M2 (performance):** The storefront photo-peek fetch (`home-overrides.js` `__lunaLoadMenuPhotos`) downloaded the full `menuOverrides` doc with `cache: 'no-store'` on first peek. Dropped `no-store` for that photo-only fetch so HTTP caching applies (prices/stock still use `no-store` in the overrides loaders). Note: the kiosk menu fetch already used cache `default` — verified in `menu-overrides.ts`.
- **L1 (bug, cosmetic):** receipt tracker step label was `'Ready'` on both branches of a ternary. Now `Ready for rider` / `Ready for pickup`, matching `statusCopy`.
- **L2 (performance):** dashboard re-rendered the whole `innerHTML` on every refresh. `render()` now short-circuits on an unchanged payload signature (stats + recent tiles + error + loading + telegram-busy + staff identity), so an unchanged refresh skips the rebuild and the forced-layout fit.
- **L3 (performance):** `getCustomerFeedback` always ran two count aggregations; the page-derived fast path was dead code for filtered views. A complete status-filtered page now derives its own count and aggregates only the other status; truncated pages still aggregate both.
- **L4 (reliability):** exported a `@deprecated` note on the blocking `hashPassword` (`scryptSync`) helper — production paths already use `hashPasswordAsync`; the sync version remains for tests/tooling only.
- **L5 (bug, low):** staff login inferred the `admin` role from the username when the server omitted `role` (greeting only; the server still enforces). Falls back to `staff` now.
- **L6 (reliability, tooling):** `assertEmulatorBuild` decided prod-vs-emulator by regexing bundled JS. The Astro build now writes `build-manifest.json` (`flavor: emulator|production`) in `astro:build:done`, and the guard trusts the marker when present (regex kept as the fallback for older builds).

## Validation

- `node --experimental-strip-types --test test/site/price-parity.test.mjs`: 7/7 pass, including the new JSON-LD drift guard (no current drift).
- `node --test functions/test/feedback_notes.test.js functions/test/staff_auth.test.js`: 40/40 pass, including new tests for the single-aggregation count path and `NEW_PIN_RE` (6–8 digits, shared by the reset script).
- `npm --prefix functions run build` (tsc): clean.
- `npm --prefix app run build`: 19 pages built; `build-manifest.json` written with `flavor: production` for a default build.
- `npm --prefix app run check` (astro check): 0 errors, 0 warnings.
- `npm --prefix app run lint` (eslint): clean.
- `npm run ci` (full local mirror of `pr-checks.yml`, including emulator-backed E2E `e2e:order` / `e2e:staff` / `e2e:fees` / `check:staff-nav`): see `.ci-local.txt` in the PR (gitleaks and PR-proof steps run in real CI only).
- Storefront photo-peek cache change is a fetch-option change only; the E2E suites exercise the storefront overrides load end to end.

## Known follow-ups (production-gated, intentionally not in this PR)

- REL-02: add the `paymentExceptions.expireAt` TTL `fieldOverrides` entry to `firestore.indexes.json` together with `firebase deploy --only firestore:indexes` (§8). The new reader is safe to roll out before the override (additive).
- SEC-02: delete legacy `pasugo_errands`/`pasugo_sessions`/`riders` rules blocks + orphaned indexes, then `firebase deploy --only firestore:rules,firestore:indexes` (§4/§8).
- REL-01: `(status, ts)` composite index, then switch the KDS fast path (§8).
- R-03: `(paymentStatus ASC, timestamp ASC)` composite index, then `orderBy('timestamp')` in `expire_unpaid.ts` (§8).
