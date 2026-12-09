# Audit fixes validation (2026-12-10)

End-to-end validation evidence for the audit-fix branch (`t3/bugfix-audit-and-full-send`).

## What changed

- Daily sales report: on total sent-state persist failure, record `deliveredChatIds` on the guard doc (mirrors `manual_report.ts` and `send_notification.ts`), so a cold retry after lease expiry skips chats that already received the report instead of re-sending.
- Retired legacy menu items (`LEGACY_MENU_PRICES`, 16 items) removed from the server price list in `create_checkout.ts`. Stale cached clients now hit the existing price-mismatch → cart-refresh path instead of ordering discontinued food at frozen prices.
- Non-staff `Delivery` orders require pinned coordinates in `place_order.ts` (previously address text only). The kiosk already blocks confirm until pinned; staff POS keeps its exemption.
- `submitFeedback` charges its fixed-window rate limit before validation and before the idempotency Firestore read, and refunds the slot when a fingerprint-matching duplicate returns the saved note. Malformed floods and idempotency probing now cost budget.
- Storefront (`menu-overrides.js`, `home-overrides.js`): when the live config fetch fails on both endpoints (primary rejection, HTTP failure resolving to a null doc, or missing `fields`), unhide the new `data-config-warn` note in both storefront pages instead of silently showing stale prices. Primary-fetch rejection now also falls through to the fallback endpoint instead of skipping it.
- CSP (`firebase.json`): `connect-src` gains `wss://*.googleapis.com wss://*.firebaseio.com` on both hosting header blocks, so Firestore's WebSocket transport is not CSP-blocked into silent long-polling.
- Fee sheet (`fee-sheet.ts`): if `dialog.showModal()` throws, the singleton unwinds (`finish(null)`, dialog removed) instead of wedging every later `openFeeSheet()` on a never-settling promise.
- Staff PIN (`verify_staff.ts`): `updateStaffPin` refuses to take over a PIN whose index owner has a `pinHash` but no `pinFingerprint` (closes the legacy index-steal race); `fetchAllStaffAccountDocs` logs an error when the 500-account scan bound is hit.

## Validation

- `npm run ci` (full): all 14 executed steps pass — TypeScript builds, Astro type check, promise lint, storefront build, function unit tests, surface audits, storefront tests, Firestore rules emulator suite, derived-views emulator suite, and the emulator-backed real-Chrome order/staff/fees/nav E2E suites. The gitleaks and PR-proof steps run in CI only.
- The E2E ordering flow exercises the new coordinate gate and server-authoritative pricing end to end (order placed, paid via test flow, receipt rendered) against the ephemeral emulators.
- Two-round review loop (fresh reader, Muse Ember 1.1 at max thinking): round 1 CHANGES (blocker: an `in` + `orderBy` KDS fast-path query needing the undeployed composite index — reverted; should: storefront warning missed the null-doc path — fixed), round 2 SHIP with one triage-ignored nit (coordinate gate ordering vs idempotency read; unreachable via the shipped kiosk).
- Storefront screenshots below were captured from the built app (`build/app`) in headless Chrome with `firestore.googleapis.com` blocked, so both override endpoints fail and the warning note becomes visible. The DOM check `[data-config-warn]` unhidden passed on both pages at all three widths.

## Storefront config-warning screenshots

![menu-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/storefront-config-warn/menu-390.png?raw=true)

![menu-768.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/storefront-config-warn/menu-768.png?raw=true)

![menu-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/storefront-config-warn/menu-1440.png?raw=true)

![home-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/storefront-config-warn/home-390.png?raw=true)

![home-768.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/storefront-config-warn/home-768.png?raw=true)

![home-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/storefront-config-warn/home-1440.png?raw=true)

## Known follow-ups (production-gated, intentionally not in this PR)

- SEC-02: delete legacy `pasugo_errands`/`pasugo_sessions`/`riders` rules blocks + orphaned indexes, then `firebase deploy --only firestore:rules,firestore:indexes` (`docs/DEPLOYMENT_STATE.md` §4/§8).
- SEC-04: enable `enforceAppCheck: true` on the five public callables only after Console metrics confirm zero legitimate drops (§3).
- `STAFF_PIN_PEPPER`: provision the secret, then bind `defineSecret('STAFF_PIN_PEPPER')` on `verifyStaff`/`updateStaffPin` and deploy functions (§1/§8).
- REL-01/PERF-01/R-03: composite index rollouts (`(status, ts)`, `paymentExceptions` TTL override, `(paymentStatus, timestamp)`) with their coordinated query switches (§8).
- Ordering flow note: regression-suite tests that assert behavior via source-text regexes (audit finding 10) and fixed-sleep E2E parity suites (finding 13) were left as-is; converting them is a separate test-infra change, not a runtime fix.
