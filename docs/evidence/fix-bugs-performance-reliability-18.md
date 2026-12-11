# Fix bugs, performance, reliability (audit 18) — e2e validation evidence

Source audit: a read-only subagent sweep (`magpie/meta/muse-ember-1.1#max`) over
`app/src`, `functions/src`, `firestore.rules`, indexes, and docs. 14 findings.
This file records what was fixed, what was declined, and the validation commands
with observed results.

## Fixed in this PR

### B-1 — personal-phone checkout inactivity wipe (medium)

`cart.astro`, `checkout.astro` and `map.astro` used the shared-kiosk 2-minute default. A
customer reading/deciding on their own phone (no pointermove on a still touch
screen) lost cart + draft after ~2m15s. All three pages now pass 15 minutes (like
receipt's 30 for customers; GCash already 5). Menu keeps the 2-minute
default. `watchInactivity` accepts an explicit window at all call sites, and
the default is now the exported `DEFAULT_IDLE_TIMEOUT_MS`.

### B-2 — placeOrder burns per-phone rate budget on local-validation rejects (low)

`enforceFixedWindowRateLimit` for the IP+phone key ran before the delivery
address check, the delivery pin check, and `parseIdempotencyKey`. Ten
malformed requests locked out that phone for 5 minutes even though no order
was attempted. The per-phone charge now runs after those three cheap checks.
The per-IP pre-validation flood brake is unchanged.

### B-3 — cart live-sync skipped when both override maps are empty (low)

`cart.astro` returned early when `config.items` and `config.customItems` were
both empty, so a deleted custom line stayed on the slip at its old price until
checkout recovery. The sync now runs whenever the cart is non-empty; the
existing no-change check still suppresses the snack when nothing changed.

### P-3 — payment-exception count fallback memo (medium, partial)

The pre-index fallback in `countOpenPaymentExceptions` re-paged up to 2,000
docs per report. It now memoizes under the same 5-minute TTL as the indexed
missing-status scan and is invalidated by the same writer/resolve hooks. The
list fallback (1,000-scan cap) still runs per call; it resolves at the
indexes deploy (P-1).

### P-5 — verifyStaff seed check single-flight (low)

Concurrent cold callers each paid a `staff_accounts.limit(1)` read before any
login limiter engaged. `ensureStaffSeeded` now shares one in-flight check per
database (the `loadMenuConfig` pattern). The misconfigured throw propagates
to every waiter; the positive/negative TTL caches are unchanged.

### R-2 — daily report scan-cap failure now warns staff (medium, partial)

Pre-backfill, the fallback scan throws `failed-precondition` past the 20-page
cap; `runDailySalesReport` logged and returned silently, so staff just
stopped receiving reports. The branch now also sends one Telegram ops warning
via `sendToAll` (best-effort: a send failure logs and never masks the skip).
Root cause remains the owner-gated derived-views backfill (P-2).

## Declined (with reasons)

- **B-4 / P-4 / R-3 / R-4**: need a rules deploy, a redesigned reconciler, a
  persistent Firestore cache evaluation, or a privacy review. All are
  tracked in `docs/DEPLOYMENT_STATE.md` §8; no `firestore.rules` edit in this
  routine PR per `AGENTS.md`.
- **P-6**: accept. The two limiter transactions per status poll are deliberate
  abuse protection at this shop's scale.

## Production-gated (no code change, owner window)

- **P-1 / R-1**: `firebase deploy --only firestore:indexes` (composites + TTLs),
  then `check:indexes-drift`. Declared in `firestore.indexes.json`.
- **P-2 / R-2 root**: run `functions/scripts/backfill-derived-views.js`
  (dry-run, then `--apply`, then verify `stats_meta/dailyStats.backfilledAt`).

## Validation (observed in session)

| Command | Result |
| --- | --- |
| `npm --prefix functions run build` | exit 0 |
| `node --test functions/test/audit_fixes.test.js functions/test/payment_reconciliation.test.js functions/test/staff_auth.test.js` | 148 pass, 0 fail |
| `node --test "functions/test/*.test.js"` | 373 pass, 0 fail |
| `npm run test:site` (314 tests) | 314 pass, 0 fail |
| `npm run ci -- --job=site,functions` | all 10 executed steps passed; 6 skipped (gitleaks linux-only, SW guard and PR-proof need PR context) |
| `npm run e2e` (emulator order/staff/fees/nav) | 65/65 nav checks; all four suites PASS |
| `npm run e2e:order` standalone | fails fast by design: "not an emulator build" — the `e2e` runner builds the emulator app first |

## Browser proof (agent-browser, dev server on 127.0.0.1:4321)

- B-3 A/B at 390px with the Firestore config route mocked to a verified-empty
  doc: old guard keeps "Ghost Burger ₱150" on the slip (total ₱270, no
  toast); fixed code drops it with the "Removed out-of-stock" snack.
  `png_diff` reports a 197,082px change in the 390x821 frame.
- B-1: checkout page rendered at 390/768/1440 after the 15-minute window
  change; no layout change (behavior only). Screenshots on the `evidence`
  branch.

Regression tests added:

- `functions/test/audit_fixes.test.js`: daily-report scan-cap branch asserts
  the ops warning reaches a mocked Telegram bot. Plus: B-2 test drives the
  real `placeOrder.run` with a counting limiter and asserts the per-phone
  budget is not charged on missing-address, missing-pin, and malformed-key
  rejects (mutation-checked: fails against the pre-fix ordering).
- `functions/test/payment_reconciliation.test.js`: fallback count memoizes
  within the TTL and invalidates on demand.
- `functions/test/staff_auth.test.js`: ten concurrent cold `ensureStaffSeeded`
  calls pay exactly one read.
- `test/site/audit-fixes.test.mjs`: cart/checkout/map pin the 15-minute window;
  cart drops the both-empty early return; `syncCartWithOverrides` drops a
  `custom_` line missing from the live config.
