# Audit — 2026-12-14 round 28

Source: max-thinking subagent audit (same model as the parent thread,
`magpie/meta/muse-ember-1.1` variant `max`) of `app/`, `functions/`,
`tool/`, tests, service workers, and `firestore.rules`. No files were
edited by the subagent. Every finding was re-verified against source in
this session before acting. Result: **0 critical, 2 high, 1 medium,
0 low** — and all three high/medium findings are the same owner-gated
production actions already sequenced in `docs/DEPLOYMENT_STATE.md`
§1/§3/§8 (round 27, H1/H2/M1) and are unchanged. Fixing them from a
code PR would either break the merge deploy (binding an unprovisioned
secret fails `validateSecretVersions`), drop legitimate orders
(App Check enforcement without Console metrics sign-off), or break the
rules-drift gate (`firestore.rules` without a coordinated deploy).
They are re-documented here so they stay tracked, not silently dropped.

## Owner-gated (verified live this session, no code change here)

- **H1 (security)** — `STAFF_PIN_PEPPER` declared but unbound
  (`functions/src/secrets.ts:22`, deliberately not exported/bound in
  `functions/src/index.ts`); prod PIN lookup uses the legacy unsalted
  SHA-256 index (`verify_staff.ts` `pinIndexDocId` without pepper) —
  offline-brute-forceable over the ≤10⁶ PIN space. This is the
  documented §1/§8 sequence, not a regression. Owner fix:
  `firebase functions:secrets:set STAFF_PIN_PEPPER` → add
  `secrets: [staffPinPepper]` to `verifyStaff`/`updateStaffPin` →
  deploy functions; logins then backfill peppered IDs and delete
  legacy ones (code paths exist). Verify:
  `npm --prefix functions run check:prod-config`.
- **H2 (security/reliability)** — No `enforceAppCheck: true` on any of
  the public callables; client activation fails open
  (`app/src/kiosk/firebase.ts:48-67`). Matches
  `docs/DEPLOYMENT_STATE.md` §3: the five §3-listed callables are
  `placeOrder`, `createCheckoutSession`, `verifyCheckoutPayment`,
  `sendOrderNotification` (staff-only, `requireStaffAsync` in
  `send_notification.ts`), and `verifyStaff`. The anon-reachable
  `submitFeedback` (`feedback/notes.ts`) is likewise unenforced and
  belongs on the same owner checklist. Owner fix: once Console App
  Check token metrics show zero legitimate drops, add
  `enforceAppCheck: true` to those callables. Verify:
  `npm run e2e:order`.
- **M1 (security)** — `kds_orders` reads gated only on `uid` + `role`
  claim (`firestore.rules:5-8, 26-29`). The 60s `summaryOnly` heartbeat
  tears down honest clients within ~60s of revocation, but a
  non-browser client holding a stolen token can still read the board
  until token expiry (~1h). Owner fix: coordinated rules deploy gating
  `isStaff()` on a server-written `staff_revocations/{uid}` doc
  (`DEPLOYMENT_STATE.md` §8 A5). Verify:
  `npm --prefix functions run check:rules-drift` after deploy.

## Fixed in this PR

- **L1 (reliability, comment accuracy)** — Stale client-deadline comment
  in `functions/src/orders/order_status.ts` claimed the receipt client
  deadline was 60s; the actual deadline is 150s
  (`app/src/kiosk/receipt-status.ts:118`, fleet convention). Corrected
  the comment to 150s. No behavior change.

## Cleared on re-read (subagent candidates, not defects)

- SW install precache failure self-heals on the next online navigation
  via `cacheAndPrune`.
- `Math.random` fallbacks in `order.ts` / `menu.astro` are dead/harmless
  because the server mints the display number.
- Fetch timeouts: every server fetch times out (10s
  `AbortSignal.timeout` at the three API sites; the map image fetch
  uses an `AbortController` with a 3s default plus a streamed byte
  cap); client geo/menu/note fetches all time out.
- XSS: server/user strings are `esc()`'d on every `innerHTML` surface;
  `tel:` hrefs are digit-stripped; payment URLs allowlist-validated
  client and server.
- Listeners/timers: KDS feed `dispose()` clears listener + all six
  timers; receipt-status, inactivity, router, dashboard/reports resize,
  login keydown, and menu-manager teardown all correct.
- Unbounded queries: KDS 2,000-doc ceiling + `limit+1` fast path,
  feedback fallbacks, payment-exceptions caps, daily/lifetime breaker,
  unpaid sweep, reconcilers — all cursor-paginated/budgeted.
- Pricing/idempotency and settlement amount verification intact.
- Round ≤ #216 fixes re-confirmed present (PIN sunset + scan bypass,
  geocoder fallback, splash handoff clear, masked photo fetch, SW
  prune counters, scan breaker, KDS same-page serve, no-IP rate
  scoping, dashboard patch, feedback flag reset).

## Validation

- `npm --prefix functions run build` — clean (subagent run).
- `node --test "functions/test/*.test.js"` — 410/410 pass (subagent run).
- `npm run ci` — see PR checks; the subagent's local site job hit a
  Windows AV-lock `ENOTEMPTY` on `app/node_modules` (environment, not
  code); re-run by the parent in this session.
