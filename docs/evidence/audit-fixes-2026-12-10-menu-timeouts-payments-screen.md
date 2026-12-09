# Audit fixes — menu mutation timeouts, payment-exception smoke probe, staff Payments screen (2026-12-10)

Follow-up to the read-only subagent audit (same model, max thinking) run this session. New findings were N1–N3; the production-gated items (SEC-02 legacy rules, staff PIN pepper, `paymentExceptions` TTL/indexes, KDS composite indexes, App Check enforcement) remain tracked in `docs/DEPLOYMENT_STATE.md` §8 and were deliberately not touched here — they need an owner-instructed deploy. The audit's speculative dual-CSP concern was closed by direct check: `curl -sI https://lunabitesanddelights.web.app/kiosk/map/` returns a single effective `Content-Security-Policy` that includes `https://maps.googleapis.com` in `script-src`.

## N1 — Menu mutations used the 15s default client timeout (reliability)

`updateMenuOverride`, `saveCustomMenuItem`, and `deleteCustomMenuItem` are the only heavy staff mutations that did not pass `timeoutSecs`. They rewrite the full `config/menuOverrides` + `config/menuPublic` docs (up to ~900 KB with photos) inside a transaction. On a cold instance or slow tablet uplink the server could commit while the client aborted at 15s, leaving staff with a stale local map and a confusing retry. All three now pass `timeoutSecs: 60`, matching dashboard/analytics/reports/notes.

Evidence: `app/src/staff/menu-manager.ts` (three `staffCall` sites); chain verified `staffCall` → `callFn` → `httpsCallable` timeout. Site CI (Astro type check + lint + build + storefront tests) passes.

## N2 — `getPaymentExceptions` missing from post-deploy smoke probes (reliability)

The hosting-merge workflow smoke-probes every callable after deploy so a dropped export can't deploy green — except `getPaymentExceptions`, the staff-only reader for verified-but-unattached payments. Added one probe line expecting HTTP 401 (staff-gated, writes nothing before `requireStaff`).

Evidence: `.github/workflows/firebase-hosting-merge.yml` probe list now covers all 21 HTTP callables; scheduled functions remain correctly excluded.

## N3 — Payment-exception queue had no staff UI (reliability/product)

`getPaymentExceptions` existed and was tested server-side, but nothing in `app/src` called it: OPEN exceptions sat in Firestore with staff able to find them only via the Console. Added a staff **Payments** screen (`/staff/payments/`) modeled on the Notes screen: OPEN/RESOLVED/ALL filter tabs, escaped rendering of reason/source/ref/session/payment IDs, paid vs expected peso amounts, cache-paint + refresh, seq-guarded fetch, dispose cleanup, and a "showing latest N" banner at the 100-doc server cap. Wired into nav (6th item; mobile grid 5→6 columns), router, staff console, and `Staff.astro` CSS. A Console runbook (filter `status == OPEN`, fields to match, RESOLVED-keeps-`expireAt` note) is recorded in `docs/DEPLOYMENT_STATE.md` §8 next to REL-02.

### E2E proof (real flow, emulator-backed)

`npm run e2e:staff` now seeds an OPEN `paymentExceptions/cs_e2e_exception` (paid ₱263.00 vs expected ₱250.00), signs in with a real PIN, opens `/staff/payments/` at 1440px and 390px, and asserts the rendered card. Observed step + zero console errors:

```json
{"step":"payments","cards":["Needs review webhook Dec 10 · 7:05 AM Amount mismatch: paid ₱263.00, expected ₱250.00 Paid ₱263.00 · Expected ₱250.00 Ref: PAYE2E001 · Session: cs_e2e_exception · Payment: pay_e2e_1"],"screenshot":"ts-staff-e2e-payments-1440.png"}
errors: []
```

The rest of the shift flow (wrong PIN → KDS → START PREPARING → MARK AS READY → dashboard → logout) still passes in the same run (`Script exited successfully (code 0)`). Screenshots: `ts-staff-e2e-payments-1440.png`, `ts-staff-e2e-payments-390.png` (published to the `evidence` branch; links in the PR body). The screen is new, so there is no before-render; `tool/png_diff.mjs` was run 1440-vs-390 as the responsive regression check.

### Unit tests

`test/site/payments.test.mjs` mirrors the Notes tests: built-page hygiene (no inline scripts/handlers), `renderExceptionCard` HTML escaping + OPEN/RESOLVED states, `formatPeso` formatting/null handling, and a `mountPayments` mount/cleanup/refresh cycle against a stubbed callable. `tool/staff_nav_check.mjs` and `tool/staff_nav_probe.mjs` screen lists now include Payments.

## Declined / deferred

- **Dashboard quick-action + KDS overflow entry points for Payments** — Payments is in the primary nav and the staff console; Dashboard also omits Notes, so this is consistent. Optional follow-up.
- **Production-gated items (T1–T5)** — unchanged, still owner-gated: SEC-02 pasugo/riders rules removal + coordinated deploy; STAFF_PIN_PEPPER provisioning/binding; `paymentExceptions` TTL override; REL-01/R-03 composite indexes; App Check enforcement. The new Payments screen works via the callable's bounded-scan fallback before the TTL/index deploy.
