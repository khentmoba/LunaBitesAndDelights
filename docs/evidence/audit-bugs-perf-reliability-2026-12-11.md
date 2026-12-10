# Audit fixes — bugs, performance, reliability (subagent audit, 2026-12-11)

A max-thinking same-model subagent audited the repo read-only (6 findings: 2 P1,
4 P2, 0 P0; pricing/payments/auth/XSS/lifecycle/cost areas all verified clean).
This change fixes every finding. Prod-gated items from `docs/DEPLOYMENT_STATE.md`
§8 are untouched (no rules edits, no deploy).

## Fixed in this change

1. **Receipt/storefront feedback forms wedge in "SENDING…" after a bfcache
   restore (P1 bug).** `sending` is a closure flag; nothing reset it when the
   page was restored from bfcache mid-submit, so every later submit early-returned.
   Both forms now reset the stuck state on `pageshow` (persisted) and
   `visibilitychange` → visible; `mountReceiptFeedback` returns a disposer and
   `receipt.astro` calls it only on the ORDER AGAIN exit (never on pagehide, or
   the bfcache reset handlers would be gone after a restore).
   `app/src/kiosk/feedback.ts`, `app/src/storefront/note-dialog.js`,
   `app/src/pages/kiosk/receipt.astro`.
2. **Order idempotency keys fell back to `Math.random()` (P1 security).** These
   keys double as the checkout access proof (`requireOrderAccess` accepts a
   matching key), so a predictable key would let a third party mint checkout
   sessions against another customer's order. `newIdempotencyKey` now fails
   closed (throws) when no CSPRNG exists, and `submitCheckoutOrder` maps the
   throw to the existing retry outcome (persists nothing, places nothing).
   `app/src/kiosk/order.ts`, `app/src/kiosk/checkout-submit.ts`.
3. **Feedback idempotency keys used `Math.random()` (P2 security).** Predictable
   keys can be pre-claimed, blocking the victim's differing-payload note under
   the server fingerprint. Both feedback forms now mint CSPRNG hex keys in the
   same `fb-` shape the server accepts (`IDEMPOTENCY_KEY_RE`:
   `functions/src/feedback/notes.ts:156`), lazily on first submit so mounting
   never throws; a keygen failure resets the send button.
   `app/src/kiosk/feedback.ts`, `app/src/storefront/note-dialog.js`.
4. **Staff service worker fetched logos network-first every load (P2 perf).**
   Logo requests were classified as shell (network-first), blocking first paint
   on flaky kitchen Wi-Fi and re-downloading unchanged bytes. They now take the
   cache-first/SWR branch like fonts (and like the kiosk worker); `CACHE`
   bumped `luna-staff-v4` → `luna-staff-v5` per the documented discipline.
   `app/public/staff/sw.js`.
5. **Menu photo compression decoded before checking size on the fallback path
   (P2 perf).** Any `createImageBitmap` probe error fell through to full `<img>`
   decode, whose pixel check runs only after rasterization — a 15 MB JPEG can
   still blow up tablet memory. Files >2 MB are now rejected when the probe
   fails or the API is absent (review-loop D2); small files keep the fallback.
   `app/src/staff/menu-manager.ts`.
6. **Daily-stats event guard could double-count at the TTL boundary (P2
   reliability, suspected).** `stats_events` guard TTL was 7 days from
   processing time; Eventarc redelivers up to ~7 days, so a late redelivery
   after guard expiry re-applied the day deltas. Guard TTL is now 14 days
   measured from event time (`GUARD_TTL_MS` exported, pinned by test).
   `functions/src/orders/derived.ts`.

## Review-loop

Round 1 (same model, max thinking) returned **SHIP** with 3 nits. Triage:
D1 (unwired disposer) ignore=yes but wired anyway — the disposer is new code
this change created; D2 (probe-absent decode hole) ignore=no — **fixed**;
D3 (visibilitychange reset racing an in-flight submit) ignore=yes — declined:
the reviewer itself said "none required", and a retry reuses the same
fingerprint/key so the server dedupes (no duplicate note). Behavior changed
after SHIP (D2 + D1 wiring), so all gates below were re-run on the final diff.

## Proof (this session, on the final diff)

- `npm run ci` — all 14 executed steps passed: functions tsc + 358 unit tests,
  Astro type check, app/functions lint, storefront build (21 pages), 289
  storefront tests, Firestore rules (emulator), derived-views (emulators),
  real-Chrome e2e order+staff+fees+nav. (One transient combined-run staff-e2e
  failure did not reproduce standalone or on full re-run — same pattern as the
  2026-12-09 run; final run green.)
- New regression tests: `newIdempotencyKey` fails closed without a CSPRNG and
  `submitCheckoutOrder` returns a retry without placing an order
  (`test/site/kiosk.test.mjs`); staff SW serves a cached logo cache-first
  (`test/site/staff.test.mjs`); menu-manager decode-guard source scan
  (`test/site/audit-fixes.test.mjs`); `GUARD_TTL_MS` 14d + event-time expiry
  pinned (`functions/test/hardening_baseline.test.js`).
- Browser rendering unchanged: screenshots at 390px / 768px / 1440px captured;
  `tool/png_diff.mjs` vs `origin/main` builds flags only animation-frame noise
  (storefront handwriting hint mid-animation; 9 px on the receipt fallback).
  This diff touches no CSS or markup. The receipt page itself needs a handoff
  state the static build lacks, so its feedback form was proven via the
  storefront dialog build + tests above.

## Prod-gated — needs explicit instruction + coordinated deploy (not in this change)

Per `docs/DEPLOYMENT_STATE.md` §8: deploy `firestore.indexes.json` (4 composites
+ 8 TTLs) then flip the KDS/unpaid-expiry/payment-exception queries; run the
derived-views and payment-exception-status backfills; provision
`STAFF_PIN_PEPPER` then bind it; enable App Check enforcement after Console
metrics confirm zero drops; decide GCash enable/retire; rules-side
session-revocation half of A5.
