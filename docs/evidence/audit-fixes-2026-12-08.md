# Audit fixes — races, reconciler starvation, truncation (2026-12-08)

Eight findings from a read-only audit, each fixed and covered below.
Already-tracked items in `docs/reliability-performance-security-baseline.md`
were deliberately left alone.

## Fixes

1. **Map page locate button could wedge disabled.** `confirm()` in
   `app/src/pages/kiosk/map.astro` superseded an in-flight locate via
   `locateSeq++` but never reset `locating`, and the locate `finally`
   only resets on a current seq. Confirm now clears `locating` too.
2. **Menu Manager mutations overwrote each other.** Price/stock saves,
   custom-item saves, and deletes all return full server snapshots, but
   ran concurrently per-item, so a slower earlier response could roll
   the UI and cache back. All three now run through one serialized
   mutation chain (`enqueueMutation`), applied in request order.
   `submitCustomForm` snapshots every payload field (editing id,
   section, subgroup, description, image) before queueing, so a save
   delayed behind another mutation cannot write onto a newer form.
3. **Menu Manager photo race.** Compression results now require both
   `formGeneration` (same form) and a new `photoGeneration` (same photo
   pick) to be unchanged, covering rapid A→B picks and Remove during
   compression.
4. **Feedback reconciler starved behind exhausted notes.** The sweep
   read only the first 50 `telegramSent:false` docs, so ~50
   attempt-exhausted notes blocked every retryable note behind them.
   It now cursor-pages with `startAfter` (bounded at 500 scanned docs)
   until it has retried its target limit or the page/collection ends.
5. **Dashboard "View all" could pin a stale list.** `fetchData` now
   clears `allOrders` on completion, closing the window where a sheet
   fetch landing mid-refresh stored an older list.
6. **Lifetime report silently truncated ranges over 3,650 days.** The
   daily-stats query now fetches limit+1 and throws
   `failed-precondition` ("narrow the date range") instead of
   presenting partial totals as exact.
7. **Storefront menu-config fetch had no deadline.** Both inline
   fetches (`/`, `/menu/`) now pass an `AbortSignal` that aborts after
   8s, so a stalled connection no longer leaves the price board
   silently stale forever.
8. **Payment-exception writer was check-then-act.** `recordPaymentException`
   now does the read-modify-write inside a Firestore transaction when
   the db provides one (preserving terminal RESOLVED status against a
   concurrent resolve), keeping the direct-write fallback for minimal
   fakes.

## Validation (observed in this session)

- `npm --prefix functions run build` — TypeScript compiles clean
  (after typing the paged reconciler query and the optional
  `runTransaction`).
- `node --test functions/test/feedback_notes.test.js functions/test/audit_fixes.test.js`
  — 35 pass, 0 fail. Includes three new regression tests:
  - reconciler pages past 55 exhausted notes to deliver the retryable
    note behind them (`zz_retry`), with existing fresh/capped/budget
    behavior unchanged;
  - `recordPaymentException` takes the transactional path and does not
    reopen a RESOLVED exception;
  - lifetime-report truncation guard passes at 3,650 docs and throws
    `failed-precondition` at 3,651.
- `npm run ci -- --job=site` — all 5 executed steps pass (Astro type
  check, promise lint, storefront build, vulnerability gate,
  storefront tests). Re-run after each review-loop fix; final run green.
- Review loop: 3 rounds, ended SHIP. Round 1 found the queued-save
  stale-form-state issue; round 2 found the same-form photo race;
  both fixed and re-verified before round 3 SHIP with no new findings.

## Screenshots

After-state captures of the two visually touched surfaces at supported
viewports (390/768/1440). The `.astro` changes are script-only (fetch
deadline; no markup or CSS changed), so before/after captures were not
taken — these show both pages render and paint prices normally after
the change. Staff dashboard/menu-manager and kiosk map behavior is
covered by typecheck, lint, site tests, and the unit tests above;
those screens are auth/interaction-gated and were not screenshot.

- Home 390px: https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-fixes-home-390.png?raw=true
- Home 768px: https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-fixes-home-768.png?raw=true
- Home 1440px: https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-fixes-home-1440.png?raw=true
- Menu 390px: https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-fixes-menu-390.png?raw=true
- Menu 1440px: https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-fixes-menu-1440.png?raw=true

## Not run

- Full `npm run ci` (all jobs, including emulator-backed suites) —
  left to PR CI.
- `npm run e2e:order` / `e2e:staff` — no order-placement or staff
  session flow changed shape; the touched logic is covered by the
  unit and site suites above.
