# Audit fixes — 2026-12-11 (scheduled audit round)

Fixes for the read-only audit's findings F1–F12. Code-fixable findings are
fixed and tested here; F2's durable fix and F7's provisioning remain
owner-gated production operations (see "Owner-gated" below) — this PR ships
the F2 interim bound (~1h → ~60s) and no rules/secret changes.

## Fixes

- **F1 (high, duplicate order)** — POS fee-sheet save no longer clears the
  idempotency key when fees are unchanged. `checkout.astro` normalizes the
  sheet output and compares it with `sameFeeList` (mirroring the KDS twin in
  `staff/kds.ts`); a changed list still clears pending so the resubmit mints
  a fresh order at the new total.
- **F2 (high, interim)** — KDS revocation heartbeat. In complete-live mode no
  poll ran the server revocation check, so a revoked staffer's stale claim
  kept the `kds_orders` listener (rules-authorized) alive until ID-token
  expiry. `kds-feed.ts` now calls `getActiveOrders {limit:1, summaryOnly}`
  every 60s while complete-live; an `auth` rejection halts the feed and tears
  down the listener. The server short-circuits that exact shape to an empty
  success after the revocation check (zero Firestore reads — a limit:1 scan
  could otherwise read up to the scan budget off the fast path), and the
  heartbeat deadline survives intervening live snapshots. The durable fix
  (revocation doc readable by `firestore.rules` + coordinated rules deploy)
  stays owner-gated — see `docs/DEPLOYMENT_STATE.md` §8 A5.
- **F3 (medium, GCash RETRY loop)** — stale-order classifier extracted to
  `isStaleCheckoutOrderError` (`payment-host.ts`), now case-insensitive and
  covering `Invalid variant …`, `Invalid items`, `Invalid quantity`,
  `Order not found`, `Order is cancelled`, `Order is already completed`, and
  the GCash-only refusal. `Order is already paid` is deliberately excluded
  (alreadyPaid succeeds to the receipt; clearing a paid order's pending
  state would risk a duplicate).
- **F5 (medium, performance)** — `getOrderStatus` charges the per-IP probe
  limiter only on the token-invalid path. Legitimate receipt polls drop from
  2 writes + 1 read to 1 write + 1 read per poll (no more probe transaction
  on the shared carrier-NAT bucket); invalid floods still cap at 2400/min/IP.
- **F6 (medium, reliability)** — revocation mutations fail closed. Every
  inconclusive check emits a structured `REVOCATION_CHECK_INCONCLUSIVE`
  log line (fleet-wide alertable), and `requireStaffAsync(…, {
  failClosedOnInconclusive: true })` rejects `unavailable` for menu
  mutations (`updateMenuOverride`/`saveCustomMenuItem`/
  `deleteCustomMenuItem`), `updateOrderFees`, and `updateStaffPin`. Reads
  stay fail-open so an Auth outage never locks the shop out of its board.
- **F8 (low, verified money)** — stale-signature paid webhook returns 500
  (redelivery) when the durable exception persist fails, mirroring every
  other verified-money branch, instead of 401 with log-only evidence.
- **F4 (low, tooling)** — `tool/parity/shoot.mjs` seeds `luna.receipt` /
  `luna.pending` as durable `{at, value}` envelopes in localStorage (the
  legacy sessionStorage form was dropped by `handoff.ts`, so captures
  silently painted the redirect target). Receipt/GCash captures now gate on
  fixture `ready` selectors.
- **F9 (low, memory)** — staff cache prunes expired entries on write from
  both stores; `kds-board` sweeps against its own 6h window.
- **F10 (low, a11y)** — GCash cancel (`min-height: 44px`) and receipt
  feedback close (`44×44px`) meet the 44px touch floor.
- **F11 (low, storage-blocked)** — checkout `restore()` preserves live
  name/phone/address when there is no saved draft, instead of blanking
  freshly typed fields on blocked-storage devices.
- **F12 (low, secrets)** — `reset-staff-credentials.js` refuses
  `--password`/`--pin` argv secrets; credentials come from
  `STAFF_PASSWORD`/`STAFF_PIN` env only.

## Owner-gated (not in this PR — production operations)

- **F2 durable:** revocation-aware `firestore.rules` (`staff_revocations`
  doc + `notRevoked()` gate) with a coordinated rules deploy; the heartbeat
  above bounds exposure to ~60s until then.
- **F7:** provision `STAFF_PIN_PEPPER`, then bind `secrets: [staffPinPepper]`
  on `verifyStaff`/`updateStaffPin` and deploy (deploy-time secret
  validation would fail the auto-deploy before provisioning). Sequence in
  `docs/DEPLOYMENT_STATE.md` §1/§8.
- App Check enforcement, indexes/TTL deploys, and the payment-exception
  backfill remain as documented in `docs/DEPLOYMENT_STATE.md` §8.

## Proof

- `npm run ci` — all 15 executed steps pass (functions build/lint/unit,
  rules + derived emulator tests, Astro check/lint/build, storefront tests,
  emulator E2E order/staff/fees/nav), 10 skipped (PR-context guards).
- New/updated tests: `getOrderStatus` probe-charge counting fake
  (`functions/test/order_status.test.js`), stale-webhook 500
  (`functions/test/payment_reconciliation.test.js`), fail-closed mutations +
  structured metric (`functions/test/staff_revocation.test.js`,
  `staff_credentials_script.test.js`), GCash classifier
  (`test/site/kiosk.test.mjs`), KDS heartbeat halt + hidden pause and cache
  prune (`test/site/audit-fixes-2026-12-11.test.mjs`), F1/F11/F4/F10
  structural guards (same file).
- Parity captures (`tool/parity/shoot.mjs --only=kiosk-receipt,kiosk-gcash`,
  emulator build, 320/390/768/1440): receipt paints `ORDER PLACED!` +
  `ORDER # LU-261115-001`; GCash paints the ready state with
  `OPEN PAYMENT PAGE`. Manifest `ready: true`, no timeouts, no page errors.
  This proves F4 (fixtures accepted, not redirected) and renders F10's 44px
  CANCEL PAYMENT target.
- E2E: `npm run e2e -- fees` passes (POS fee flow incl. the seeded
  idempotency-key reload scenario); full order/staff/fees/nav E2E passes
  inside `npm run ci`.
