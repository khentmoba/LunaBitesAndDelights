# Audit fixes — 2026-12-14 round 29

Source: scheduled review subagent (`magpie/meta/muse-ember-1.1`, variant
`max`, read-only) tasked with bugs / performance / reliability across
`app/`, `functions/`, `tool/`, CI and deploy config. Result: **no P0,
no P1** — the P1-class items were the already-documented owner-gated
production residuals in `docs/DEPLOYMENT_STATE.md` §1/§3/§8 (App Check
enforcement off, `STAFF_PIN_PEPPER` declared but unbound, staff
revocation rules half, GCash dormant) and are not code defects. Five
P2s were filed; all five are fixed here, plus one sibling from review.

## Fixed in this PR

1. **Money total (bug)** — `itemsTotalOf` in `functions/src/orders/fees.ts`
   counted a line with a missing/zero quantity as ₱0 while daily stats,
   Telegram formatting, and the KDS all count it once. `updateOrderFees`
   rebuilds `totalAmount` from it, so a fee edit on a legacy/hand-edited
   order silently understated the total. Now mirrors every other reader:
   `rawQty > 0 ? rawQty : 1`.
2. **Service-worker counters (performance)** — `kiosk-sw.js` and staff
   `sw.js` increment counters on every new cache entry. Kiosk incremented
   both `navCount` and `assetCount`; staff incremented all three. The
   inflated counts persist for the worker's life (they only seed when
   null), so the prune fast-paths stop tripping and every write falls
   through to a full `cache.keys()` enumeration. Each worker now
   increments only the class being written.
3. **Menu Manager O(n²) (performance)** — `updateCardInPlace` scanned the
   whole card list per card, and `renderList` calls it per visible entry
   (~90 entries). `renderList` now builds one `Map<itemId, element>` per
   group and passes it in.
4. **Single-flight options (reliability)** — `fetchMenuConfig` returned
   the leader's promise verbatim to joiners, so a `throwOnError` probe
   joining a plain flight inherited its abort controller, timeout, and
   swallow semantics: a failed fetch read as a verified-empty menu. The
   flight now always carries the full outcome; each caller (leader
   included) maps it through its own `throwOnError`/`signal`/timeout. A
   joiner abort cuts its own wait without cancelling the shared fetch.
   (Review round 1 also fixed a pre-aborted-signal early return that
   left the mapped rejection unhandled.)
   - **Sibling (review round 1, D2)** — the Telegram payment-confirmation
     amount in `notification_format.ts` fell back to fee-inclusive
     `totalAmount` for the same legacy orders; it now derives food-only
     (`totalAmount` − stored fees) like settlement, so the display
     matches what was paid.
5. **Settlement amount (bug/reliability, GCash dormant)** —
   `expectedPaidAmountPhp` fell back to fee-inclusive `totalAmount` when
   `verifiedTotal` was absent, although PayMongo only charges the
   food-only total. A fee-carrying legacy GCash order would have settled
   against the wrong expectation and queued as `amount_mismatch`. It now
   derives food-only as `totalAmount − feesTotalOf(normalizeStoredFees(fees))`
   when stored fees exist, falling back to `totalAmount` otherwise.
   GCash is currently kill-switched off, so this is latent until enabled.

## Regression tests added

- `functions/test/order_fees.test.js` — missing/zero quantity counts once.
- `functions/test/audit_fixes.test.js` — fee-carrying legacy order settles
  food-only; `verifiedTotal` still wins; fee-free order unchanged.
- `functions/test/telegram_notification.test.js` — legacy fee-carrying
  confirmation displays the food-only figure.
- `test/site/service-worker-cache.test.mjs` — per-class counter increments.
- `test/site/menu-overrides.test.mjs` — throwOnError joiner rejects on a
  failed flight (plain caller still swallows); joiner abort resolves empty
  without cancelling the flight; pre-aborted throwOnError joiner rejects
  promptly with no unhandled rejection.

## Validation

- `npm --prefix functions run build` — clean.
- `node --test functions/test/*.test.js` — 412/412 pass.
- `node --test test/site/menu-overrides.test.mjs test/site/audit-fixes.test.mjs test/site/staff.test.mjs test/site/service-worker-cache.test.mjs` — pass.
- `npm run ci` — all 15 executed steps pass (Astro/tsc, lint-promise
  checks, storefront tests, Firestore rules emulator tests, derived
  views emulator tests, e2e staff/fees/nav emulator flows). The
  `e2e:order` suite fails in this checkout with `receipt never painted
  (pickup-cash)`; reproduced identically on the unmodified base commit
  (ce3dac4a) with all changes stashed, so it is pre-existing and
  unrelated to this diff. GitHub PR checks are authoritative.
