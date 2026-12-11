# 2026-12-11 audit fixes — KDS poll chain + e2e readiness waits

Source: read-only audit subagent (same model, max thinking) over the full
codebase. Two findings; both fixed. Production-gated items in
`docs/DEPLOYMENT_STATE.md` §8 were explicitly out of scope and unchanged.

## Finding 1 — KDS poll chain could silently die (reliability)

`app/src/staff/kds-feed.ts`: when polling was engaged only because the live
window was truncated, a poll timer firing while the tab was hidden dropped
itself without rescheduling, and `setHidden`'s visible branch skipped
truncated-live mode entirely. Out-of-window Pending tickets then never
reached the kitchen board until an unrelated order event arrived.

- Hidden poll fire now reschedules (`scheduleNextPoll(); return;`) instead
  of dropping the chain; the sync stays gated on visibility/offline/sign-in.
- `setHidden(false)` now re-arms `scheduleNextPoll()` whenever
  `pollingEngaged()` — covers live+truncated, which neither the sync branch
  nor the ≥30s reconnect branch covers.
- The three unchanged-snapshot early returns in the live handler now call
  `ensureFallbackTimers()` when `truncated`, so a reconnected listener whose
  first snapshot is unchanged cannot strand the poll either.

## Finding 1 (low-confidence) — staff `showDialog` unguarded `showModal`

`app/src/staff/ui.ts`: `d.showModal()` threw `InvalidStateError` when another
modal was already open, leaving an untracked dialog in the DOM. Now guarded
the same way `fee-sheet.ts` guards it: on throw, untrack + remove, return the
closed element. (Other `showModal` sites checked: fee-sheet and inactivity
already guard; note-dialog and the menu sheet guard via `open` checks.)

## Finding 2 — tooling fixed settle sleeps (reliability)

- `tool/parity/shoot.mjs`: `staff-kds` names a paint-level `ready` selector
  (`.kds [data-board] [data-list]` — only exists after `renderBoard`; bare
  `[data-board]` is static mount HTML and `.kcol` doesn't exist in the narrow
  tabs layout). Shoot polls it for 45s instead of the 2.5s default settle.
- `tool/staff_nav_check.mjs`: screenshot loop waits for each screen's root
  (45s) instead of a fixed 900ms sleep; KDS root is `[data-board] [data-list]`
  for the same reason. Paint failures are now reported as failed checks.
- `tool/parity/order_e2e.mjs`: readyState+fixed-sleep replaced with
  `waitFor` on real paint signals — `[data-filled]` unhidden for the form
  (restore-on-pageshow clobbers earlier typing; the draft address is still
  awaited for delivery), typed values reflected before clicking CONFIRM,
  and `[data-receipt]` unhidden with non-empty headline before reading.
  All `waitFor` timeouts now throw with the run name instead of proceeding.
- `tool/parity/staff_e2e.mjs`: private-use glyph regex uses explicit
  `\uE000-\uF8FF` escapes like `fees_e2e.mjs`, instead of literal glyphs.

## Validation

- New regression tests `test/site/audit-fixes-2026-12-11.test.mjs`: 5/5 pass
  (fake-clock KDS poll-chain survival across hidden gaps + unchanged-snapshot
  early returns; showDialog guard source check; tooling readiness checks).
- `npm run ci` (local .ci-local): all 14 executed steps pass — functions
  build/lint/tests, rules + derived-views emulator suites, site build +
  storefront tests, and the full e2e (order + staff + fees + nav, 65s).
- During development the e2e exposed two real timing bugs in the new waits
  (`.kcol` absent in tabs layout; pageshow `restore()` clobbering typed
  values) — both fixed, nav suite dropped from 149.6s to ~14s.
- Review loop (fresh max-thinking reviewer): round 1 CHANGES (D1 paint-level
  predicates, D2 swallowed timeouts, D3 load-bearing tests; D4 ignored in
  triage) → round 2 SHIP.
