# Audit fixes (slim pricing, placement timeouts, reload-loop guard) — 2026-12-10

Same-model max-thinking subagent audit, then fixes. PR #158 already landed
several items from its own sweep (payment-exception reader, PIN-change UI,
count aggregation, JSON-LD drift guard, PIN minimum, config UID leak, slim
client menu loads, CI timeouts); this change closes the remaining
code-only findings from the follow-up audit. Production-gated items
(SEC-02 legacy `pasugo_*`/`riders` rules, REL-01 KDS `(status, ts)` index,
R-03 unpaid-expiry oldest-first index, REL-02 `paymentExceptions` TTL
policy) stay out of scope — they need a coordinated `firebase deploy` and
are tracked in `docs/DEPLOYMENT_STATE.md`. The notification-reconciler
marker redesign (unresolved-order read amplification) is likewise deferred.

## Fixes

- **Slim-first server pricing** (`functions/src/menu/overrides.ts`):
  `loadMenuConfig` reads the slim `config/menuPublic` projection first
  (written in the same transactions as the full doc) and falls back to
  `config/menuOverrides` only when the slim doc is missing (rollout
  window), mirroring the client `fetchPublicMenuConfig`. Pricing needs
  names/prices/variants/stock only, so cold `placeOrder`/
  `createCheckoutSession` reads drop from up to ~900 KB (base64 photos)
  to a few KB. A verified-empty slim doc is trusted without the fallback.
- **Placement timeouts** (`app/src/kiosk/order.ts`,
  `functions/src/orders/place_order.ts`): the kiosk passes a 45s deadline
  to the `placeOrder` callable (was the 15s default, mirroring
  `submitFeedback`), and the server callable gets `timeoutSeconds: 120`
  so it outlives the client. A slow mobile first attempt no longer fails
  spuriously while the order may still commit; idempotent retries remain
  safe either way.
- **Server-minted display numbers** (`functions/src/orders/place_order.ts`):
  `placeOrder` always uses `serverOrderNumber()` (6-hex suffix). The
  client/staff passthrough is gone: the kiosk's 3-char suffix (~33k
  values/second) could mint identical `LU-…` numbers from two POS
  terminals submitting in the same second. Responses already return
  `orderId` and clients prefer it; idempotency fingerprints never
  included `orderId`.
- **Staff router reload guard** (`app/src/staff/router.ts`): the one-shot
  chunk-reload marker now probes persistence. Where `sessionStorage`
  throws (private mode, blocked storage) the marker cannot survive the
  reload it guards, so the catch renders the mount error directly
  instead of `location.assign`-ing into a fresh document that would
  loop forever on the kitchen tablet. RETRY remains one user-initiated
  reload by clearing the marker first.
- **PIN-login scan cache** (`functions/src/auth/verify_staff.ts`): the
  index-miss fallback scan (`fetchAllStaffAccountDocs`, up to 500 docs)
  is cached ~30s per warm instance, invalidated in-process whenever a
  PIN changes (legacy upgrade, backfill, `updateStaffPin`). Wrong-PIN
  attempts previously paid a full `staff_accounts` read before the dummy
  scrypt; the `staff_pin_index` fast path still bypasses the scan.
- **Storefront timers** (`app/src/storefront/home-overrides.js`,
  `app/src/storefront/menu-overrides.js`): `timedFetch` keeps its 8s
  abort timer id and clears it in `.finally` when the fetch settles,
  matching the photo loader in the same files.
- **Kiosk photo mirror** (`app/src/pages/kiosk/menu.astro`): the full
  menu doc (custom-item photos, up to ~900 KB) is mirrored in
  `sessionStorage` with a 10-minute TTL so menu → cart → menu revisits
  skip the re-download. The mirror is gated on a per-item fingerprint
  (`id + updatedAt + hasImage`), so a same-id photo replace/delete
  invalidates it; slim prices/stock still fetch fresh on every load.

## Tests

- `functions/test/menu_overrides.test.js`: new cases — slim projection
  read-first with the full-doc read throwing if touched (photo bytes
  never reach pricing), missing-slim fallback to the full doc, and
  `placeOrder`'s 120s timeout pin alongside the existing F4 pins.
- `functions/test/audit_fixes.test.js`: the two `loadMenuConfig` cache
  cases now assert only `menuPublic` is read.
- `test/site/staff.test.mjs`: new case — under blocked `sessionStorage`
  the router renders the mount error with no automatic `assign`; RETRY
  grants exactly one user-initiated reload and re-navigation still
  shows the error instead of looping.
- `test/site/kiosk.test.mjs`: new source pin — `placeOrder` passes the
  45s deadline.
- `test/site/audit-fixes.test.mjs`: new cases — storefront `timedFetch`
  clears its timer (both scripts); the kiosk photo mirror key,
  fingerprint gate, and write-after-fetch assertions.

## Verification (this change)

- `npm run ci` (full) — all 14 executed steps pass: TypeScript builds,
  Astro type check, lint (app + functions), storefront build, npm audit
  gates, 283 functions unit tests, 256 site tests, Firestore rules
  emulator suite, derived-views emulator suite, and the emulator-backed
  real-Chrome order/staff/fees/nav E2E suites. Gitleaks and PR-proof
  steps are CI-only; the local fast lane (`npm run ci -- --fast`) also
  passed after the review-round fixes.
- Kiosk menu screenshots at 390px / 768px / 1440px (this change touches
  `menu.astro` load logic only — no layout, copy, or styling changes;
  screenshots confirm the menu still paints identically with live
  prices and custom-item photos). Published to the `evidence` branch and
  embedded in the PR body. Before/after capture (base
  `79345f2` vs this change) compared with `tool/png_diff.mjs`: 768px and
  1440px identical; 390px differs by 128px inside one promo-card image
  region (lazy photo paint timing — visually identical cards).

Review round (fresh max-thinking reader) requested changes on the first
pass: the in-memory reload marker dies with the document under blocked
storage, so the automatic reload could still loop across documents
(blocker), plus a weak photo-cache fingerprint nit. Fixed by probing
marker persistence (mount error instead of assign under blocked
storage; RETRY stays user-initiated) and folding `updatedAt`/`hasImage`
into the fingerprint. A third nit (single-flight for the PIN scan) was
triaged as ignorable: bounded at 500 docs, human-paced logins, 30s cache
covers steady state. Re-verified with a second max-thinking review
(SHIP, both fixes resolved) before filing.

No `firebase deploy`, no `firestore.rules` edit in this change.
