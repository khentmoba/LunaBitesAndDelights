# Subagent review fixes — validation record (2026-12-09)

A read-only subagent review (same model, max thinking) found bugs,
performance, and reliability issues. Code-fixable findings were fixed;
production-gated items (App Check enforcement, legacy `firestore.rules`
blocks, `STAFF_PIN_PEPPER` provisioning, composite indexes for KDS /
unpaid-expiry / `paymentExceptions` TTL) were left untouched per
`docs/DEPLOYMENT_STATE.md` and remain tracked there (SEC-02, SEC-04,
REL-01, REL-02, R-03).

## Fixed

- **Notifications:** split-mode delivery now records photo recipients in
  `deliveredChatIds` (`sendDeliveryNotification`), so a text-leg failure
  cannot resend the full alert to chats that already received it;
  multi-chunk Telegram sends log the accepted duplicate-prefix risk.
- **Receipt polling:** exponential backoff with jitter on consecutive
  errors (15s → 120s cap, reset on success/manual refresh).
- **KDS feed:** adaptive poll backoff (20s → 120s) across consecutive
  poll failures, with the interval surfaced in the snapshot/board label;
  polling stays engaged for truncated live windows and reschedules after
  stale-seq polls.
- **`fitLabels`:** returns a disposer (removes resize listener, cancels
  RAF); receipt page disposes on `pagehide`/again-click and re-arms on
  bfcache `pageshow`.
- **Menu:** lazy photo patch updates only `.card__photo` nodes from the
  fetched `imageDataUrl` instead of rebuilding every custom card.
- **Checkout:** rate limit runs before input validation; radio groups get
  the APG keyboard pattern (roving tabindex, arrows/Home/End) via
  `app/src/kiosk/radio-group.ts`; same pattern for item-sheet options,
  receipt feedback chips, and the storefront note dialog.
- **`placeOrder`:** a validation throw (rename + out-of-stock) now
  re-canonicalizes items (`rejectOutOfStock: false`, `menuItemId` still
  resolves) and matches inside a fresh transaction before giving up, so
  an already-committed order dedupes instead of throwing.
- **Staff PIN:** unexpected throws refund the reserved failure slot
  (uncapped, window-scoped; capped variant kept on the success path);
  auto-seeding is gated behind `LUNA_SEED_STAFF_ACCOUNTS=1` and the seed
  cache is keyed per database.
- **Stats:** `dayDeltas` compares contributions canonically (sorted item
  keys), so reorder-only writes cost no increment transactions.
- **Feedback counts:** complete `all` pages derive counts from the page
  instead of two `count()` aggregations per fetch.
- **Dashboard:** `fitValues` caches per DOM node (WeakMap), so re-renders
  cannot hit a stale scope signature; resize clears explicitly.
- **Geo:** `maximumAge: 30_000` for the auto-centre position.
- **Prerender:** `/kiosk/menu/` dropped from speculation-rules prerender
  (its live-menu fetch should not fire on hover intent).
- **CI runner:** stops a job at its first failed step and verifies
  marker packages before trusting `node_modules` as current.

## Validation

- `npm run ci` (local): all 14 executed steps passed — functions build,
  lint, 267 unit tests; rules emulator; derived views; site typecheck,
  lint, build, storefront tests; e2e order+staff+fees+nav in real Chrome.
- `node tool/check_pr_proof.mjs --body-file <body>` passed before opening
  the PR.
- UI screenshots at 320/390/768/1440 published to the `evidence` branch
  and embedded in the PR Evidence section.

## Not fixed here (production-gated, see DEPLOYMENT_STATE.md §8)

- App Check enforcement stays OFF until Console metrics confirm zero
  legitimate drops (SEC-04).
- Legacy `pasugo_*`/`riders` rule blocks and orphaned indexes need a
  coordinated `firestore:rules`/`firestore:indexes` deploy (SEC-02).
- `STAFF_PIN_PEPPER` Secret Manager provisioning + `defineSecret`
  binding, then backfill deletes legacy unsalted index docs.
- Composite indexes `(status, ts)`, `(paymentStatus, timestamp)`, and the
  `paymentExceptions` TTL `fieldOverrides` entry need coordinated
  `firestore:indexes` deploys before the matching query changes land.
