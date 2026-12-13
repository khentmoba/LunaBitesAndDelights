# Audit fixes — round 3 (2026-12-13): end-to-end validation evidence

Source: same-model audit subagent (Muse Ember 1.1, max thinking) on 2026-12-13.
Scope fixed here: every code-fixable P2 from that audit plus the interim
legacy-PIN warning. The four P1s (App Check enforcement, `STAFF_PIN_PEPPER`
provisioning/binding, staff-revocation `firestore.rules` gate, legacy-PIN
hard cutoff) are owner-gated production steps sequenced in
`docs/DEPLOYMENT_STATE.md` §8 and are deliberately untouched by this PR.

## Changes validated

1. **SW cache-bump guard** (`tool/check-sw-cache-bump.mjs`): `evaluateSwCacheBump(changed, versions)` now requires a `CACHE` version change vs base when version evidence is supplied; `swCacheVersion()` extracts the constant. CLI reads `git show $BASE_SHA:<worker>` / `$HEAD_SHA:<worker>`. A worker-file touch without a version change fails; a worker created by the PR (no base CACHE, head CACHE present) passes.
2. **Inactivity retry cap** (`app/src/kiosk/inactivity.ts`): `warn(retryAttempt)` — modal-busy retries capped at 5 with 1s→2s→4s backoff, then the main idle timer re-arms (`warn(0)` after `timeoutMs`).
3. **Dashboard exceptions seq guard** (`app/src/staff/dashboard.ts`): `exceptionsSeq` monotonic guard in `loadExceptions()`; merged with upstream's `exceptionsLoading` RETRYING state on the 2026-12-13 rebase.
4. **Feedback single read** (`functions/src/feedback/notes.ts`): `duplicateResult(snap?)` reuses the already-read snapshot; honeypot charge documented as deliberate.
5. **Catalog uniqueness** (`tool/sync-menu-catalog.mjs`): fails loud (exit 1) on duplicate non-header item names; `test/site/price-parity.test.mjs` behavior test pins it. Verified: 75 items, zero duplicates.
6. **placeOrder idempotency key** (`functions/src/orders/idempotency.ts` `requireIdempotencyKey`, `place_order.ts`): non-staff without a key → `invalid-argument` before the per-phone charge; staff POS exempt; malformed keys still reject for everyone.
7. **Stale comments** (`kds.ts`, `receipt-status.ts`, `order_status.ts`): indexes-live (2026-12-11) wording per `DEPLOYMENT_STATE.md` §8 item 7; dead `STATUS_RATE_MAX` / `STATUS_DOC_KEY_PREFIX` removed; `orderStatusRateKey` `@deprecated`.
8. **Legacy PIN warn** (`functions/src/auth/verify_staff.ts`): `isLegacyLengthPin(pin)` exported; successful legacy-length login emits `logger.warn`. Cutoff stays owner-timed.

## Proof (run on the rebased head, `t3/bug-performance-reliability-fixes-6`)

- `npm run ci` — **all 15 executed steps passed**: functions TS build + lint + unit tests; app astro check + lint + build + storefront tests; rules emulator tests; derived-views emulator tests; E2E order+staff+fees+nav flows (emulator, real Chrome). 2 PR-context steps skipped locally (SW cache guard, PR proof) — authoritative in GitHub PR CI.
- Targeted behavior suites (all pass):
  - `node --test test/site/service-worker-cache.test.mjs test/site/price-parity.test.mjs` — 15 pass (incl. new CACHE-version, new-worker, and name-uniqueness tests).
  - `node --test functions/test/hardening_baseline.test.js functions/test/feedback_notes.test.js --test-name-pattern "placeOrder rejects keyless|duplicate retry costs|isLegacyLengthPin|parseIdempotencyKey"` — 70 pass (incl. new key-gate, single-read, PIN-helper tests).
  - `node --test test/site/staff.test.mjs --test-name-pattern "watchInactivity caps|loadExceptions sequence"` — 95 pass (incl. new retry-cap and seq-guard tests).
- Review loop (Muse Ember 1.1, variant max): round 1 **SHIP** with 3 nits. D1 (new-worker guard unsatisfiable) fixed; D3 (misplaced `@deprecated` docblock) fixed; D2 (stale comment in `functions/src/reporting/lifetime_report.ts`, untouched by this diff) triaged IGNORE (`functions/src/reporting/lifetime_report.ts:99` pre-existing) and left as a follow-up.
- `node tool/sync-menu-catalog.mjs` — regenerated catalog, 75 items, no duplicate-name failure.

## Known residuals (not in this PR)

- `functions/test/hardening_baseline.test.js` still contains source-regex pins (44+ sites) contrary to `CODING_STANDARDS.md:21`. Converting them is a separate, larger test refactor; this PR does not add new source-regex assertions (the two new `hardening_baseline` tests are behavior tests through compiled callables).
- Owner-gated P1 sequence in `docs/DEPLOYMENT_STATE.md` §8 (unchanged): pepper provision+bind → App Check enforcement after Console metrics → revocation rules deploy → GCash sandbox E2E / retire decision → legacy-PIN cutoff after the warn counter proves migration.
