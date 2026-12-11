# Audit fixes — 2026-12-11 (end-to-end validation evidence)

Closes the code-level findings of the 2026-12-11 audit subagent run (no
Critical, no new High). Production-gated items (indexes/TTL deploy, backfills,
`STAFF_PIN_PEPPER` binding, App Check enforcement, GCash enablement) were
deliberately **not** touched — they need explicit owner instruction plus a
coordinated `firebase deploy`, tracked in `docs/DEPLOYMENT_STATE.md` §8.

## Fixes

1. **Bug (Medium)** — `submitFeedback` (`functions/src/feedback/notes.ts`):
   the staff rate-limit exemption now re-verifies the live session via
   `verifySessionNotRevoked`, mirroring `place_order.ts`/`create_checkout.ts`.
   A demoted staffer's revoked token is now rejected instead of enjoying a
   rate-limit-free hour until ID-token expiry.
2. **Reliability (Medium)** — runtime-error trail
   (`app/src/kiosk/runtime-errors.ts`, `app/src/staff/login.ts`,
   `app/src/staff/staff.css`): the last-visit error trail is now surfaced
   read-only on the staff sign-in gate with a Dismiss button that clears it.
   It anchors to the card (not `[data-body]`, whose `innerHTML` `render()`
   rewrites) and never throws.
3. **Bug (Low)** — storefront caches
   (`app/src/storefront/menu-overrides.js`, `home-overrides.js`): both
   `readSlimCache` implementations and the photos mirror now reject
   future-dated entries (`age < -5min`) and drop them, mirroring
   `menu.astro`'s `readPhotosMirror`.
4. **Reliability (Low)** — SW cache-bump guard
   (`tool/check-sw-cache-bump.mjs`): asset dirs now map to the specific
   worker(s) serving them (`ASSET_DIR_WORKERS`), so a kiosk photo swap with
   only a staff-worker bump fails the guard instead of serving stale bytes.
   Logos/fonts (which both workers cache-first/SWR) require both bumps.
5. **Perf/flake (Low)** — emulator E2E suites
   (`tool/parity/fees_e2e.mjs`, `staff_e2e.mjs`, `tool/staff_nav_check.mjs`,
   `tool/staff_nav_probe.mjs`): unconditional post-action `sleep()` calls
   replaced with `waitFor(<asserted condition>)` (fee totals, fee rows,
   card containment, viewport widths, nav state, dialog-anchored photo
   checks, settle frames). PIN-typing pacing and process-exit sleeps kept.

## Validation

- `npm run ci -- --verbose`: **14/14 executed steps passed** (11 skipped are
  the designed linux-binary / PR-context steps). Functions typecheck, lint,
  unit tests; Firestore rules tests; derived-views tests; site typecheck,
  lint, build, storefront tests; all four emulator E2E suites
  (order 4.5s, staff 12.3s, fees 7.2s, nav 6.5s; total E2E wall-clock 46s vs
  82s before the sleep conversions).
- `node --test test/site/service-worker-cache.test.mjs`: 5/5 pass, including
  the new wrong-worker cases.
- The fees suite timed out twice during development on two of the new wait
  conditions (my arithmetic: `₱119`/`30`-regex instead of the actual fee-inclusive
  totals `₱283`/`₱168`); corrected and now passing — the waits assert the same
  values the steps themselves assert.
- Gate banner screenshot-verified in real Chrome at 390px / 768px / 1440px
  (seeded trail, correct card containment after a `width: auto` fix):
  `docs/evidence/runtime-error-banner/gate-diag-{390,768,1440}.png`.
- Impeccable detector over the changed UI files: one pre-existing
  `side-tab` warning on the untouched boot-progress stripe (line 16); the new
  banner uses a full border and produced no finding.

## Not done (owner-gated, tracked in DEPLOYMENT_STATE.md §8)

- `firebase deploy --only firestore:indexes` and removing `continue-on-error`
  from the prod-config gate in the merge workflow (must land in that order).
- Derived-views and payment-exception backfills.
- `STAFF_PIN_PEPPER` provisioning + secret binding.
- App Check enforcement; GCash enable/retire decision.
