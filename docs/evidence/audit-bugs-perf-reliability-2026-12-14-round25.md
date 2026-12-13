# Audit fixes — round 25 (bugs / performance / reliability)

Source: a read-only audit subagent (same model, max thinking) over the whole
repo, followed by fixes here and a 3-round review loop (SHIP on round 3).

## Findings fixed

- **B1 — staff gate wiped customer handoffs on cold arrival.** `show('login')`
  from `shown === null` no longer drops the durable receipt/GCash pending;
  POS cart, checkout draft and staff caches still clear (D6 split:
  `leaveScreen(dropCustomerHandoffs)`).
- **B4 — dead Refresh button.** The receipt tracker hid Refresh only on a
  terminal status; a stopped-but-non-terminal tracker (`not-found`) now hides
  it via `stopped || isTerminalOrderStatus(...)`.
- **B2 — kiosk menu prices/stock never refreshed.** `menu.astro` now refetches
  the live config (cache-bypassing, throttled, unanchored throttle) on bfcache
  restore and tab-visible.
- **R1 — storage-blocked devices lost receipt/draft silently.** New
  `storageWorks()` probe (both stores, fails closed) in `handoff.ts`; checkout
  snacks the shopper to screenshot order details before confirming, GCash
  carries the warning in its always-visible summary.
- **B5 — POS checkout usable in customer mode until the role resolved.**
  Confirm is held while the stored-user hint is pending or a stored staff
  user's role is unresolved; `submit()` re-checks; a 5s bound (registered
  before the session import) resolves as customer instead of stranding.
- **P1 — reconciler read full order docs every 5 minutes.** All three scan
  queries now `.select()` the fields the candidate checks and the
  snapshot-delivered payment message use; the orders pass returns
  `{ sent: false }` on re-read failure instead of delivering a garbled alert
  from the projected snapshot (D3).
- **B3 — storefront prices/stock never refreshed on bfcache restore.**
  `home-overrides.js` / `menu-overrides.js` re-apply on persisted `pageshow`
  and tab-visible (throttled, cache-bypassing), update existing custom rows in
  place (guarded on the `custom_` prefix, D8), hide deleted/OOS customs, and
  restore section containers/notes/titles when a section restocks (D2).

## Verification (this session)

- `npm run ci` — **15 executed passed**, 10 skipped (PR-context steps);
  `.ci-local.txt` written. First run hit a cold-start E2E flake; the re-run
  passed the E2E order/staff/fees/nav flows in real Chrome.
- `npm --prefix functions test` — **404 pass / 0 fail** (11 suites), including
  the new P1 projection test and D3-path coverage (fakes now implement
  `doc().get()` so the fresh re-read runs).
- Site tests on the four touched suites — **214 pass / 0 fail**, including new
  B1 cold-arrival, B4 stopped-tracker, R1 probe, and B2/B3/B5/D8–D14 pins.
- `node tool/screenshot.mjs --serve build/app` — rendered proof at 390px and
  768px for the touched surfaces (links in the PR body).

## Review loop

3 rounds (budget 3, not extended). Round 1: D1–D7 (all
triage `IGNORE: no`, all fixed). Round 2: D2 still open via D8 + nits D9–D14
(D10 ignored: cosmetic toast divergence). Round 3 (diff-only): **SHIP** —
D2/D8 resolved; D15 nit (duplicate `orderId` in the payment projection) fixed
and re-verified before filing.

## Out of scope (owner/production-gated, per DEPLOYMENT_STATE.md §8)

App Check enforcement, `STAFF_PIN_PEPPER` binding, rules/indexes deploys, and
the GCash enable/retire decision — none touched by this change.
