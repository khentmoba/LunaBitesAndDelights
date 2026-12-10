# Audit fix round — bugs, performance, reliability (2026-12-10)

Source: read-only subagent audit (same model, max thinking) + parent verification of every finding against source before editing. Prod-gated items (composite index/TTL deploy, `STAFF_PIN_PEPPER` provisioning, legacy `pasugo_*`/`riders` rules cleanup, App Check enablement) were intentionally **not** changed — see `docs/DEPLOYMENT_STATE.md`. M5 (lazy function imports) was deferred: the baseline doc defers it "until dependencies grow" and p95 measurement needs Cloud Monitoring.

## Findings fixed

| ID | Severity | Fix |
|---|---|---|
| H1 | High (bug) | Staff Payments queue gains a **Mark resolved** action on OPEN cards (`payments.ts`, `payments.css`), wired to `resolvePaymentException` with an in-flight guard, optimistic cache write, and snack feedback. Dashboard resolve now invalidates/flips the `payments:{filter}` caches so the queue never repaints a resolved item as OPEN. |
| H2 | High (reliability, code-only part) | `getPaymentExceptions` fallback (no composite index) now **pages** the newest-first scan (200/page, 1000-scan cap, warn-logged when capped) until `limit` OPEN matches are collected, instead of filtering a single newest-400 window that starves stuck money behind RESOLVED rows. Index + TTL deploy remains prod-gated. |
| M1 | Medium (perf) | `fetchActiveOrders` fallthrough budget is seeded from the fast-path read count; the truncated fallthrough is limited to one `maxDocs`-bounded page (worst case 2001 + page instead of 2001 + 2000 reads per poll) while still serving the newest tickets with `truncated=true`. |
| M2 | Medium (reliability) | GCash client timeouts raised (`createCheckoutSession` 30s→60s, `verifyCheckoutPayment` 30s→45s) and `createCheckoutSession` server `timeoutSeconds: 120` — pairs client/server like every other heavy callable. Dormant until the GCash tile is enabled; retry still recovers via stored-session reuse. |
| M3 | Medium (a11y bug) | GCash verify error now carries `role="alert"` so screen readers announce failure vs. still-processing. |
| M4 | Medium (reliability) | Staff PIN login client timeout 30s→60s; `verifyStaff`/`updateStaffPin` gain `timeoutSeconds: 120` for the never-indexed fallback scan path. |
| L1 | Low (reliability) | Kiosk SW bumped to `luna-kiosk-v4`; activate also sweeps legacy Flutter caches (`flutter-*`) exactly once (the retire script can never install again once `kiosk-sw.js` owns the scope). Stale header comment in `sw.js` corrected. |
| L2 | Low (a11y bug) | GCash spinner honors `prefers-reduced-motion` (2.4s duration), matching `.spinner`. |
| L3 | Low (bug) | Storefront `?pick=` with a comma-joined label for multi-select items now resolves to a ready cart line (deduped, `maxSelect`-bounded, price = base + Σ variant prices, matching server `validateAndPriceItems`); invalid subsets still open the choice sheet. |
| L4 | Low (reliability) | Staff cache treats future-dated entries (device clock moved backward) as expired instead of fresh indefinitely. |

## Tests added

- `test/site/payments.test.mjs` — OPEN card renders the resolve button (session id carried), click calls `resolvePaymentException`, tile leaves the OPEN list without refetch; RESOLVED cards render none; in-flight state disables + labels.
- `test/site/staff.test.mjs` — future-dated cache entries read as expired and are dropped.
- `test/site/menu.test.mjs` — labelled multi-select picks resolve; duplicates collapse; over-`maxSelect` and bogus labels fall to `needsChoice`.
- `functions/test/payment_reconciliation.test.js` — fallback pages past 405 RESOLVED rows to surface an old OPEN exception beyond the newest-400 window.
- Updated pinned assertions in `test/site/kiosk.test.mjs` (GCash timeouts 45s/60s) and `functions/test/hardening_baseline.test.js` (budgeted guard shape).

## Verification (all observed this session)

- `npm run ci` — **all 14 executed steps passed**: TS build, lint, unit tests (292 functions tests), Astro check/build, storefront tests, Firestore rules emulator suite, derived-views emulator suite, and the real-Chrome e2e order/staff/fees/nav flows.
- `npm run e2e -- staff --out=docs/evidence` — **PASS (18.1s)**; regenerated Payments screenshots show the new **Mark resolved** button at 390px (see PR evidence) and the suite exercises the dashboard resolve flow end to end.
- Static shots via `tool/screenshot.mjs`: GCash page at 390px (validPending guard → checkout with empty slip, no stale pending) and storefront menu at 390px.

## Not changed (deliberately)

- **Prod-gated deploys:** `(status, lastSeenAt)` index + `paymentExceptions.expireAt` TTL (H2 deploy part), `STAFF_PIN_PEPPER` provisioning, legacy `pasugo_*`/`riders` rules (SEC-02), App Check on public callables (SEC-04). Each needs an explicit owner instruction + coordinated deploy per `docs/DEPLOYMENT_STATE.md`.
- **M5 (lazy imports):** deferred per `docs/reliability-performance-security-baseline.md` (PERF-02) until cold-start p95 justifies it; needs Cloud Monitoring data.
