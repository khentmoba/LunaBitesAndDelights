# Subagent audit fixes — 2026-12-08

A max-thinking review subagent (same model as the parent thread) audited the
repo for bugs, performance, and reliability issues: 10 confirmed findings and
9 speculative ones. This doc records what was fixed in code, what was
declined and why, and what remains production-gated.

## Fixed in this change

| # | Finding | Fix |
| --- | --- | --- |
| 4 | PR gate never ran `fees`/`nav` E2E suites | `.github/workflows/pr-checks.yml` e2e job now runs `npm run e2e` (all four suites, one emulator boot); `test/site/ci-local.test.mjs` updated to match. Local `npm run ci` replays the same step. |
| 7 | Permanent Telegram failure had no app recovery path | Staff KDS cards gain a Telegram **ALERT** action (`app/src/staff/kds-view.ts`, `kds.ts`, `kds.css`) calling `sendOrderNotification` under the staff session. Icon-only below 459px so the total keeps its column. |
| 8 | No order-total ceiling on `placeOrder` | `assertOrderTotalWithinCeiling` extracted in `functions/src/orders/fees.ts` (shared with fee edits, same `MAX_ORDER_TOTAL`) and enforced in `place_order.ts` after pricing. |
| 9 | `npm run test:site` failed on a fresh checkout | Root `test:site` now builds the app first (`npm --prefix app run build && node --test ...`), matching CI order. |
| S1 | Staff router could reload-loop on chunk-load failure | One-shot `sessionStorage` guard per path in `app/src/staff/router.ts`: after one full reload for a missing chunk, the mount-error retry screen renders instead of `location.assign` looping. Cleared on successful mount. |
| S2 | Daily report claimed its lease before aggregating (2-min TTL could expire mid-aggregation → double-send) | `runDailySalesReport` now aggregates before the claim transaction, mirroring `manual_report.ts`. Aggregate failures write no lease. |
| S4 | `sendOrderNotification` non-staff proof was doc id + guessable display number | Callable is now staff-only (`requireStaff`); always `forceRetry`. No app caller existed outside the new staff UI (kiosk alert path is the `onOrderWritten` trigger). |
| S5 | Late-paid GCash orders sorted/aged by placement time on the board | Server projections (`projectOrder`, `projectKdsMirrorOrder`) emit `sortTime` (mirror `ts` / max(placed, paidAt)); client carries it through `kdsOrderFromDoc` and `mergeKdsOrders`/`isDelayed`/elapsed rendering use `orderTimeOf`. |
| S6 | KDS snapshot signature omitted fields | Signature now includes `lat`, `lng`, `feesTotal`, `entryType`, `sortTime`, and item `price`. |
| S7 | Display order numbers could collide (3 hex chars/sec) | `serverOrderNumber` suffix is now 3 random bytes (6 hex chars). |
| S8 | Empty `staff_accounts` seeded unusable accounts with only a warn log | Seed now logs at error level naming the dead-login consequence. |
| S9 | `loadMenuConfig` had no single-flight | Concurrent cold callers share one in-flight fetch per Firestore instance (`menuConfigInFlightByDb` WeakMap), cleared on settle/invalidate. |

New/updated tests: functions 240/240 (single-flight, ceiling helper incl.
boundary, daily-report no-lease-on-aggregate-failure, staff-only
`sendOrderNotification` for anonymous and non-staff callers, `projectOrder`
expectation); site 203/203 (late-paid sort/age, signature coverage for
lat/lng/feesTotal, `kdsOrderFromDoc` shape, ci-local e2e step).

## Declined

- **S3 (webhook rate-limit before HMAC):** declined. The existing test
  `paymongoWebhook rejects invalid signatures before touching Firestore rate
  limits` encodes the deliberate order, and it is the cheaper one: HMAC
  verification is local CPU, while the fixed-window limiter writes Firestore
  on every call — rate-limiting first would make invalid-signature floods pay
  Firestore writes and let an attacker burn the shared per-IP window with
  junk. Signature-first stays; the 120/min limiter still throttles verified
  traffic, and instance count is capped globally.

## Production-gated (documented in `docs/DEPLOYMENT_STATE.md` §8, not code-only fixes)

These need an explicit owner instruction plus a coordinated production
deploy; merging repo-only edits would either fail the rules/indexes drift
gate on `main` or break deploys, so they are deliberately not in this PR:

- **#1 SEC-02 legacy `pasugo_*`/`riders` rules** — delete rule blocks, then
  `firebase deploy --only firestore:rules,firestore:indexes`, re-run drift
  checks. Collections are empty in prod; live rules still allow public
  list/create until deployed.
- **#2 Staff PIN pepper** — provision `STAFF_PIN_PEPPER`, then land the small
  `defineSecret` + `secrets: [...]` binding on `verifyStaff`/`updateStaffPin`
  and deploy functions. Binding before provisioning would fail the functions
  deploy that runs on merge.
- **#3 App Check enforcement** — stays OFF until Console token metrics confirm
  zero legitimate drops (repo policy, `DEPLOYMENT_STATE.md` §3).
- **#5 KDS active-order scan** — durable fix is the `(status, ts)` composite
  index deployed first, then switching `fetchActiveOrders` to
  `orderBy('ts','desc').limit(maxDocs)`. Lowering the fast-path limit alone
  would reintroduce silent truncation.
- **#6 `paymentExceptions` TTL** — add the `fieldOverrides` entry together
  with `firebase deploy --only firestore:indexes`.
- **#10 eager function imports** — deferred by the audit itself; deps are
  small. Revisit when deps grow; measure p95 before any `minInstances`.

## Evidence run

- `npm --prefix functions run build` + `lint` — pass.
- `npm --prefix functions test` — 240/240 pass.
- `npm --prefix app run check` — 0 errors, 3 hints. `npm --prefix app run lint` — pass.
- `npm run test:site` — 203/203 pass (builds first, per finding #9).
- `npm run ci` — all 14 executed steps pass, including rules emulator tests,
  derived-views emulator tests, and the full E2E job (order + staff + fees +
  nav, real Chrome, 71s).
- UI: staff KDS captured against the emulators at 320/390/768/1440
  (`tool/parity/shoot.mjs --only=staff-kds`) before (detached HEAD worktree)
  and after; `tool/png_diff.mjs` per viewport shows changes confined to the
  card action row (new ALERT action). ALERT/FEE labels collapse to icons by
  card container width (`@container (max-width: 340px)` on `.kcard`), which
  also covers the 1024px three-column tablet band where labeled actions
  overflowed the total — verified at 1024×768 in the same capture rig
  (total column intact, no overlap). After screenshots are embedded in the
  PR from the `evidence` branch.
- Not run: production drift checks and any `firebase deploy` (prod-gated
  items above); live Telegram/PayMongo behavior.
