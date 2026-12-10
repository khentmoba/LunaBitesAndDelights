# Audit fixes — bugs, performance, reliability (2026-12-10, round 2)

Source: read-only subagent audit (same model, max thinking) run this session.
Findings F1–F11 verified against source before editing; prod-gated items
(secret provisioning, index/rules deploys, App Check/GCash enablement) were
deliberately **not** deployed — repo-side declarations landed where safe and
the deploy steps stay tracked in `docs/DEPLOYMENT_STATE.md` §8.

## Findings fixed

| ID | Severity | Fix |
|---|---|---|
| F3 | P1 reliability | `timeoutSeconds: 120` on `updateOrderStatus`, `updateOrderFees`, `updateMenuOverride`, `saveCustomMenuItem`, `deleteCustomMenuItem`, `updateFeedbackStatus` — pairs the 60s client deadlines like every hardened sibling; a cold-instance commit at ~60s no longer reads as a false failure. |
| F5 | P2 bug | `formatExceptionTime` pins `timeZone: 'Asia/Manila'` on both locale calls, matching Notes/receipt-status/dashboard. |
| F2/F4 | P1 perf | Declared `(paymentExceptions: status,lastSeenAt)`, `(kds_orders: status,ts)`, `(orders: paymentStatus,timestamp)` composites in `firestore.indexes.json`. Deploy remains prod-gated (`firebase deploy --only firestore:indexes`); bounded-scan fallbacks stay as safety nets until then. Orphan `pasugo_*` index deletion rides the same deploy. |
| F1 | P1 security | `staffPinPepper` declared in `secrets.ts` but deliberately **not bound** yet: firebase-tools validates bound secrets at deploy time and throws on a 404, so binding before provisioning would fail the hosting-merge auto-deploy. Sequence (provision → bind → deploy) is recorded in `DEPLOYMENT_STATE.md` §1/§8. Provisioning stays owner-gated. |
| F8 | P2 reliability | `stripLoneSurrogates` in `cleanStr`/`optStr` drops unpaired surrogates before any Firestore write (mirrors client `sliceCodeUnits`); fee labels in `normalizeFees`/`normalizeStoredFees` run through the same stripper (review D3). |
| F9 | P2 reliability | Receipt + GCash pending hand-offs persist in `localStorage` with a 24h envelope expiry (legacy sessionStorage copies still read; clears remove both stores). Checkout draft + cart stay session-scoped so a shared kiosk never leaks the next customer's form. |
| F6 | P2 perf | Kiosk menu starts slim+full fetches in parallel instead of a sequential waterfall on a stale photo mirror. Per-item doc split deferred (write-side whole-map rewrite noted). |
| F11 | P2 docs | `DEPLOYMENT_STATE.md` §1/§4/§8 updated: rules match prod `3f7fa2fe` (verified 2026-12-10), SEC-02 reduced to orphan-index deletion, PIN-pepper declared-but-unbound with the provision→bind sequence, index declarations recorded, TTL status marked unconfirmed (F7). |

## Not changed (deliberately)

- **F10 App Check enforcement / dormant GCash callable:** owner-gated per
  `DEPLOYMENT_STATE.md` §3/§8 — no code change until metrics/sandbox E2E exist.
- **F7 TTL confirmation:** needs `check:prod-config` against prod; recorded as
  an open confirm step in §8 rather than asserted either way.
- **KDS/sweep query switches:** follow-up code PRs *after* the index deploy
  (deploy-first ordering per §8).

## Tests added

- `test/site/payments.test.mjs` — `formatExceptionTime` renders PHT (12:05 PM
  for 04:05Z) regardless of device timezone.
- `test/site/kiosk.test.mjs` — receipt/pending round-trip through
  localStorage, draft stays session-scoped, 24h expiry sweeps, legacy session
  copy reads, null-save clears both stores.
- `functions/test/hardening_baseline.test.js` — `stripLoneSurrogates` keeps
  valid pairs, drops lone surrogates, wired through `cleanStr`/`optStr`.
- `functions/test/check_firestore_indexes_drift.test.js` — repo
  `firestore.indexes.json` declares the three audit-required composites with
  exact field orders.
- `test/site/staff.test.mjs` — gate F11 expiry test stubs `localStorage` so
  the durable pending clear is asserted in the store it actually lands in.
- `functions/test/menu_overrides.test.js` — the six F3 callables carry
  `timeoutSeconds: 120` (endpoint pins alongside the F4 siblings).
  `functions/test/hardening_baseline.test.js` — `STAFF_PIN_PEPPER` stays
  declared-but-unbound until provisioned (deploy-time validation guard,
  review D1). Fee-label surrogate stripping covered in
  `functions/test/order_fees.test.js`.

## Verification (observed this session)

- `npm run ci` — **all 14 executed steps passed** (TS build, lint, 292+
  functions tests, Astro check/build, 277 storefront tests, Firestore rules
  emulator suite, derived-views emulator suite, real-Chrome e2e
  order/staff/fees/nav). First full run hit a flaky staff assertion
  (`cardGone: false` on the resolve step); staff suite passes standalone
  (18.7s) and the second full CI run is green.
- `npm run e2e -- staff` — PASS (18.7s); the Payments card renders
  `Dec 10 · 2:01 PM` (PHT-pinned) in the live flow.
- Menu screenshots at 320/390/768/1440 from the real build
  (`docs/evidence/audit-fix-screens/`); before/after `png_diff` at 390px:
  134 px differ in one 75×31 region (paint-timing noise, no layout change).
