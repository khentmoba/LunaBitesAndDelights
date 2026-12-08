# Subagent audit fixes — round 3 (2026-12-08)

A same-model subagent at max thinking audited the repo for bugs, performance,
and reliability issues (read-only; 4 medium + 8 low, no critical/high).
Disposition of every finding — all twelve fixed:

| # | Finding | Disposition |
|---|---------|-------------|
| M1 | Menu-config cache could be overwritten by a stale in-flight read (`functions/src/menu/overrides.ts`) | **Fixed.** Per-DB generation counter bumped by `invalidateMenuConfigCache`; a fetch only writes the cache if the generation is unchanged when it lands (mirrors the client seq guard). Regression test: hanging first fetch returning the old price cannot re-cache over the post-mutation fetch. |
| M2 | KDS fee-sheet dialog orphaned across staff navigation/logout (`app/src/kiosk/fee-sheet.ts`) | **Fixed.** New `closeFeeSheet()` resolves the open sheet with null; called from `closeAllDialogs()` (staff ui) and the KDS screen dispose, so the modal never floats over the next screen and never resolves a save into a disposed screen. Behavioral JSDOM test. |
| M3 | Reports screen discarded cached data when the refresh failed (`app/src/staff/reports.ts`) | **Fixed.** `reportViewState` keeps the body (with range chips) whenever data exists and demotes the error to a `.derr` banner with Retry, matching dashboard/notes. Unit test on the view-state decision. |
| M4 | Offline token verification wiped the mirrored staff session and flashed login (`app/src/staff/session.ts`) | **Fixed.** The defer branch now preserves the cached/matching staff user instead of `emit(null)` when the snapshot names the same user; deferred retry still verifies for real. Behavioral test: no null emission, snapshot intact. |
| L1 | Kiosk SW counted fonts/images as navigation entries (`app/public/kiosk/kiosk-sw.js`) | **Fixed.** `isKioskNav` excludes `/kiosk/fonts/` and `/kiosk/images/`; VM-level test proves the 12-entry nav budget no longer evicts assets. |
| L2 | Storefront custom-item photos could permanently fail after one slow peek (`app/src/pages/index.astro`) | **Fixed.** The photo fetch is AbortController-aborted on the 8s timeout, the cached promise is cleared on timeout/failure so the next peek retries, `data-photo-pending` survives a load that applied nothing, and an already-created panel syncs its image when a retry succeeds. |
| L3 | Silent KDS listener starts could duplicate live listeners (`app/src/staff/kds-feed.ts`) | **Fixed.** A dedicated `listenerStarting` flag coalesces concurrent starts (cleared when registration lands or the initial-fallback declares the start failed). Behavioral test with a hanging listen(). |
| L4 | GCash cancel claimed no order was saved after one was placed (`app/src/pages/kiosk/gcash.astro`, checkout, payment-cancel) | **Fixed.** Cancel-back keeps `pendingDocId`/`idempotencyKey`/`pendingCart` so a GCash resubmit dedupes to the same order (the PENDING handoff is still cleared); snack and payment-cancel copy now truthfully say the unpaid order is saved and expires. GCash tile remains disabled. |
| L5 | Dashboard "View all" sheet silently no-opped when a refresh raced it (`app/src/staff/dashboard.ts`) | **Fixed.** The stale-sequence return now shows a short "Refreshing orders — tap View all again" snack instead of nothing. |
| L6 | Kiosk menu fully shoppable before live overrides resolved (`app/src/pages/kiosk/menu.astro`) | **Fixed.** Card taps await `overridesReady` (with a brief "Loading live prices…" toast) and re-check `card.hidden` afterwards, so an item fresh overrides hide no longer opens at base price/stock. Server remains authoritative. |
| L7 | Unconditional `staff_pin_index` delete could clobber a concurrent backfill (`functions/src/auth/verify_staff.ts`) | **Fixed.** Prune now runs in a transaction that re-checks the doc still points at the stale mapping before deleting. End-to-end fake-DB test: stale ghost index pruned, scan fallback verifies the PIN, index backfilled for the real account. |
| L8 | KDS board re-serialized every card on each publish (`app/src/staff/kds.ts`, `kds-view.ts`) | **Fixed.** Rendered card HTML is cached by order id + snapshot signature + elapsed-minute bucket + checked/busy/auth state, pruned to orders still on the board. Per-column DOM writes keep their existing string guard. Unit test on key stability/busting and pruning. |

## Review-loop refinements

Two review rounds (fresh reviewer, triage after each) tightened four of the
fixes above; the shipped behavior includes them:

- **M4/session:** the snapshot-preserving defer now tracks a separate
  token-verified username, so a still-offline deferred retry re-defers
  instead of stopping permanently (first review, D1).
- **L3/KDS feed:** in-flight start attempts and the installed live listener
  carry separate sequence numbers (`listenSeq` vs `activeListenSeq`), the
  fallback timer abandons hung starts by bumping the sequence, and both
  event handlers ignore non-current listeners — an offline blip or a hung
  lookback can no longer deafen or tear down the healthy listener
  (reviews D2, twice refined).
- **L2/storefront photos:** the lazy loader unwraps Firestore REST
  `mapValue.fields` (a pre-existing bug underneath the retry fix), clears
  its timeout on settle, and treats a fields-less doc as a miss. Verified
  by a built-page behavioral test with slim + full payloads. (D3)
- **M3/reports:** data presence is scoped to the requested cache key
  (`dataKey`), so switching preset/range cannot paint the previous key's
  figures under the new chip. (D4)

## Validation

- `npm --prefix functions test` — 254 pass (incl. new M1/L7 regressions).
- `npm run test:site` (production build + site tests) — 230 pass (incl. new
  fee-sheet/session/KDS-feed/storefront-photo behavioral tests and the SW VM test).
- `npm --prefix app run lint` — clean.
- Full `npm run ci` — all 14 executed steps PASS (Astro check, lint, build,
  functions unit tests, Firestore rules emulator tests, derived-views
  emulator tests, and the emulator E2E order/staff/fees/nav flows in real
  Chrome). The PR-proof step runs in GitHub CI with PR context.
- Screenshots of the affected public surfaces at 320/390/768/1440px from the
  production build (`tool/screenshot.mjs --serve build/app`), published to the
  evidence branch and embedded in the PR. The changes are behavioral (async
  races, error states, caching) with no intended visual delta; the captures
  confirm the storefront, kiosk menu, and staff gate render unchanged.

## Decisions

- M2: the fee sheet keeps its own dialog (it is shared with the POS checkout),
  so teardown goes through an exported `closeFeeSheet()` wired into both
  `closeAllDialogs()` and the KDS dispose rather than moving screens onto the
  staff dialog registry.
- L4: copy fixed *and* pending state preserved, so enabling the dormant GCash
  tile later dedupes instead of duplicating orders; switching payment method
  to Cash on checkout still clears pending deliberately.
- L6: taps wait for the config settle (bounded by the existing fetch timeout)
  rather than disabling cards, preserving the menu's always-paints behavior.
- L8: cache keys reuse the feed's own snapshot signature plus everything else
  a card paints from (checked items, busy/auth state, whole-minute age), so a
  hit can never serve a card that would render differently today.
- No `firestore.rules` change, no deploy, no secret or config changes.
