# Audit round 2026-12-11 — code fixes (bugs / performance / reliability)

Source: read-only subagent audit (0 critical, 1 high, 6 medium, 7 low). Code-fixed here; production-gated items documented as owner commands in `docs/DEPLOYMENT_STATE.md` §8.

## Code fixes

- **BUG-4** `functions/src/orders/derived.ts` — `shouldNotifyKitchen` now excludes `Completed` as well as `Cancelled`, so a GCash order staff-completed while `AWAITING_PAYMENT` never fires a "please prepare" alert when payment settles. Same guard added to the staff-retry callable in `functions/src/orders/send_notification.ts` (review-loop D1).
- **BUG-3** `functions/src/util/security.ts` — `verifySessionNotRevoked` fails closed on provably-dead tokens (`auth/id-token-expired`, malformed `auth/argument-error`) and on `auth/user-disabled` (review-loop D2); transient Auth blips keep the documented warn-and-proceed anti-lockout fallback. Emulator seams exempted via emulator-host/demo-project env detection (production sets none).
- **REL-3** `functions/src/reporting/daily_report.ts` — the in-memory sent shortcut now merges the instance's delivered chat IDs into the guard write, so a failed sent-state persist no longer drops the partial-delivery trail.
- **BUG-5** `app/src/staff/kds-data.ts` — `kdsOrderSignature` JSON-encodes its field array; raw `|`/`\n` joins could collide across field boundaries and suppress a board rebuild.
- **BUG-6** `app/src/pages/kiosk/checkout.astro` — `restore()` preserves `phoneTouched` when the restored phone value is unchanged (map/GCash round trip), instead of hiding a seen phone error on every `pageshow`.
- **PERF-3** `app/src/kiosk/receipt-status.ts` — after 20 successful polls the interval steps 15s → 30s (long-open receipt tabs stop paying four rate-limit transactions a minute); cadence text rides alongside the Updated clock (review-loop D3/D5).
- **REL-2** `app/src/kiosk/runtime-errors.ts` — the tripwire also persists a bounded (5-entry, pathname-only, PII-free) trail to `localStorage` for post-hoc diagnosis; console behavior unchanged (review-loop D4/N2 pinned by test).
- **PERF-4** `app/src/storefront/home-overrides.js`, `menu-overrides.js` — slim config mirrored in `sessionStorage` with a 2-minute TTL, mirroring the photos-loader pattern.

## Owner-gated (not run — documented in `docs/DEPLOYMENT_STATE.md` §8)

- PERF-1/REL-1: `firebase deploy --only firestore:indexes` (3 composites + 8 TTLs declared in `firestore.indexes.json`), verify with `check:indexes-drift`.
- PERF-2: derived-views backfill (dry-run then `--apply`, confirm `stats_meta/dailyStats.backfilledAt`).
- BUG-1 (App Check enforcement) and BUG-2 (`STAFF_PIN_PEPPER` provisioning + binding): deliberate sequencing per §8 SEC-04 / §1.
- REL-4: delete the `menuPublic` self-seed once the slim doc is confirmed live.

## Verification (observed this session)

- `npm --prefix functions run build` — tsc clean.
- `npm --prefix functions test` — 376/376 pass (incl. new `functions/test/audit_round_2026_12_11.test.js`).
- `npm --prefix app run check` — 0 errors, 6 pre-existing hints.
- `npm --prefix app run lint`, `npm --prefix functions run lint` — clean.
- `npm run test:site` — 318/318 pass (incl. new BUG-5 signature test, REL-2 trail test, PERF-3 fake-timer cadence test, PERF-4 mirror test).
- `npm --prefix functions run test:derived` — 8/8; `test:rules` — 12/12 (emulator).
- `npm run ci --job=site` — all 14 executed steps passed, incl. real-Chrome e2e order + staff + fees + nav.
- Review-loop: round 1 CHANGES (D1–D5, all fixed), round 2 SHIP; N1 declined (ignored per triage — re-read wouldn't close the TOCTOU), N2 fixed (test now pins pathname-only persistence with a non-empty query string).
