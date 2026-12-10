# Audit fix round 7 — bugs / performance / reliability (2026-12-10)

Branch: `t3/fix-bugs-performance-reliability-7` (base `faddc47`).
Subagent audit (same model, max thinking) found 5 low-severity issues; no
critical/high/medium, no regressions of PRs #172–#174. All five fixed.

| ID | Sev | Finding | Fix |
| --- | --- | --- | --- |
| B1 | low (bug) | `void promise.finally(...)` in the shared menu-config in-flight cleanup minted a second, also-rejecting branch that surfaced as an unhandled rejection on every failed cached fetch (`app/src/kiosk/menu-overrides.ts`) | Single handled branch: `void promise.then(cleanup, cleanup)` |
| P1 | low (perf) | `getActiveOrders` fast path ignored the caller's limit and read up to 2,001 active mirrors per KDS poll cycle (`functions/src/orders/kds.ts`) | Ordered `(status, ts)` composite query limited to `maxDocs + 1` (sentinel preserves the truncation fallthrough); missing-index (prod-gated, `DEPLOYMENT_STATE.md` §8) degrades to the old unordered full-window read. New shared `isMissingIndexError` in `functions/src/util.ts`; `feedback/notes.ts` deduped onto it (re-export preserves its test surface) |
| P2 | low (perf) | Feedback list `hasMore = notes.length >= limit` forced both count aggregations on every exactly-full page (`functions/src/feedback/notes.ts`) | `limit + 1` probe (as `getPaymentExceptions`), sliced before return; extra doc never reaches the client |
| P3 | low (perf) | Unhashed images served with week-long cache (`firebase.json`) | `/_astro/**` images immutable-year; `/img/**` 1h + SWR; other unhashed images keep 7d |
| R1 | low (reliability) | Parity/nav E2E scripts picked a random Chrome debug port with no retry — the race `tool/screenshot.mjs` already fixed | Shared `waitForChromeDebugPort` (free port + respawn retry, per-attempt profile dir) in `tool/parity/cdp.mjs`, wired into `order_e2e`, `staff_e2e`, `fees_e2e`, `shoot`, `staff_nav_check`, `staff_nav_probe`, `perf_probe` |

## Validation

- `npm run ci` — all 14 executed steps pass (functions build + 332 unit
  tests, app check + lint, site build + 282 site tests, emulator rules and
  derived-view suites, emulator E2E order/staff/fees/nav in real Chrome
  exercising the new Chrome-launch helper and the bounded KDS fast path).
- `node --check` clean on all touched `tool/` scripts; `firebase.json` parses.
- C2+B7 test updated for the ordered bounded query (`orderBy ts desc`,
  `limit = maxDocs + 1`) plus a missing-index fallback scenario asserting
  the unordered path serves the full window with `truncated: false`.
- Review loop (Ember 1.1 max, round 1): SHIP with 5 nits; triage fixed
  D1 (comment beneficiary), D3 (helper dedupe), D5 (per-attempt profile);
  D2/D4 ignored with reasons. Re-ran full CI green after the fixes.

## Not covered / follow-ups

- No UI surface change (cache headers + tooling only), so no screenshots;
  E2E lane provides the rendered-flow proof.
- Prod-gated items unchanged: the `(kds_orders: status, ts)` index stays
  declared-not-deployed in `firestore.indexes.json` (§8); the functions
  deploy on merge picks up the fallback-safe code, and the bounded path
  engages automatically once indexes deploy (`firebase deploy --only
  firestore:indexes`, owner-gated).
