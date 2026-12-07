# Audit bugfixes — end-to-end validation evidence (2026-12-08)

Subagent audit (21 findings) followed by fixes in this PR. Production-gated
items (pasugo rules SEC-02, App Check SEC-04, PIN-pepper provisioning, KDS
composite index, GCash enable/retire) were deliberately not deployed from a
code-only PR; see `docs/DEPLOYMENT_STATE.md` §8.

## Commands run (this session, branch `t3/full-send-subagent-bug-fixes`)

- `npm run test:site` — 192 pass, 0 fail (new: menu-config timeout, cart
  unsubscribe, KDS truncated-live preservation + poll reconciliation +
  live-truncation retention, dashboard sheet label, receipt without telegram
  flag, fee-carrying GCash food-only amount, image-reference guard).
- `npm --prefix functions test` — 227 pass, 0 fail (new: peppered PIN doc IDs,
  fee-carrying server-priced checkout total).
- `npm run ci -- --fast` — all 9 executed steps PASS (functions build+lint+
  tests, app typecheck+lint, Firestore rules emulator, storefront build,
  derived-views emulator). Skipped: outdated/audit (fast mode), PR-proof
  (needs PR context).
- `npm run e2e` — PASS order, staff, fees, nav (47/47 nav checks) on the
  final rebased head. Notes: the first full run flaked on `fees` (33.1s FAIL)
  and passed on rerun. After rebasing onto #137 (trailing-slash directory
  routes), the order and nav harnesses failed on stale no-slash path
  expectations; `tool/parity/order_e2e.mjs`, `tool/staff_nav_check.mjs` and
  `tool/staff_nav_probe.mjs` now use the canonical trailing-slash forms (the
  receipt itself rendered correctly throughout), and the full suite passes.
- Screenshots via `tool/screenshot.mjs --serve build/app` at 390/768/1440 for
  `/`, `/menu/`, `/kiosk/checkout/`, `/staff/`; published to the `evidence`
  branch (@b4e8c14) and embedded in the PR. Impeccable detector over changed
  UI: one pre-existing advisory in `test/site/kiosk.test.mjs` (font-size ramp),
  no new findings.

## Behaviour pinned by tests

- `createCheckoutSession` persisted-total check includes stored manual fees
  (`expectedPersistedOrderTotal`); PayMongo amount stays food-only.
- Menu-config fetch aborts after 8s (`AbortSignal` via `AbortController`,
  caller signal combined); checkout surfaces retry instead of hanging.
- Truncated KDS live snapshots preserve polled active orders; live data wins
  for overlapping ids, the 20s poll keeps reconciling while truncated, and a
  completed preserved ticket is evicted by the next poll.
- The kiosk sends the food-only amount to PayMongo for GCash
  (`PendingPayment.amount` = sum of server items) while the receipt total
  stays fee-inclusive.
- Daily report claim TTL 5m→2m with `retryCount` 3→5 (lease outlives one
  60s invocation, expires before retries exhaust).
- Receipt no longer warns from a `telegramSent` signal the server never sends;
  legacy receipts carrying the flag still validate.

Implemented without test coverage (review rounds 2–3): `placeOrder`
idempotent retries refund the rate-limit slot (`releaseWindowSlot`) on both
dedupe paths, and checkout text input no longer clears a placed GCash pending
order. No site test or E2E re-submits with the same idempotency key or seeds a
non-null `pendingDocId`, so neither path is covered by any test yet.
