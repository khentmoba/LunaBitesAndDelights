# Audit round 2026-12-13 (round 2): end-to-end validation evidence

Branch `t3/audit-fixes-full-send` on top of `67b3fda` (PR #209 merge).
Scope: the 12 findings (F1–F12) from the scheduled bug/perf/reliability
review subagent, plus the review-loop fixes (D1–D6).

## What changed (summary)

- **F1/D1 (reliability):** every post-send Telegram guard write is now
  backoff-retried — sent-state fallbacks, photoSent persists, and the
  error-path partial-delivery writes in `send_notification.ts`,
  `daily_report.ts`, `manual_report.ts` (shared `persistDocWithBackoff` /
  `persistPhotoSent` helpers), plus the feedback-note fallbacks in
  `notes.ts`. No single-shot duplicate-send guard remains.
- **F2 (perf/cost):** `getOrderStatus` charges a bounded per-instance
  in-memory probe gate before the order read; same-key forged floods are
  shed without a Firestore read. Token-valid polls still pay zero writes.
- **F3 (bug):** `normalizeDraft` drops a stored `idempotencyKey` that
  does not match the server regex (a malformed key previously wedged
  checkout in an infinite retry loop).
- **F4/D4 (perf/reliability):** credential-reset script uses
  fingerprint-narrowed, bounded-concurrency owner scan (pepper set) or a
  full `pinHash` fallback scan (pepper unset), and refuses when the index
  owner is fingerprint-less with a `pinHash` — mirroring `updateStaffPin`.
- **F5 (observability):** verified-but-unparseable PayMongo webhooks log
  at error (top-level shape only) instead of warn; still ack 200.
- **F6 (bug):** KDS `tel:` href is digit/+ only; display text verbatim.
- **F7 (a11y):** menu-manager restores focus to Save/Reset/stock-toggle
  buttons after mutations (dataset comparison, no selector interpolation).
- **F8/D2 (bug):** dashboard exceptions RETRY paints disabled + RETRYING…
  while a load is in flight (`render()` before the await).
- **F9 (bug):** staff console resend date uses UTC+8 arithmetic
  (`kiosk/order.ts` `phtDateLabel`), not locale-dependent `format('en-CA')`.
- **F10 (bug):** KDS ordered fast path reports truncation only when the
  eligible (post-lookback) set overflows, not on a stale sentinel.
- **F11 (reliability):** staff service worker falls back to the cached
  `/staff/` shell for offline deep links evicted from the nav cache.
- **F12 (perf):** storefront speculation prerenders use `conservative`
  eagerness (no fetch work on hover/metered connections).

## Evidence

All commands run locally on 2026-12-13 (this worktree):

1. `npm run ci` — **all 15 executed steps passed**: gitleaks secret scan;
   functions TypeScript build; app Astro type check; lint (both);
   storefront build; vulnerability gates (both); functions unit tests;
   site tests; Firestore rules emulator tests (8s); derived-views
   emulator tests (41–47s); E2E order + staff + fees + nav flows in real
   Chrome against ephemeral emulators (43–159s). Skipped locally (run on
   GitHub PR checks): service-worker cache-bump guard and PR-proof gate
   (need PR context).
2. Targeted suites during development:
   - `functions`: 222 tests pass across telegram_notification,
     order_status, staff_credentials_script, audit_fixes,
     feedback_notes, daily_stats, payment_reconciliation (incl. the new
     F5 error-log behavior test with a real HMAC-signed unparseable
     envelope → 200 + error log, no warn line).
   - `hardening_baseline`: 49/49 (updated to count `persistPhotoSent`
     call sites after the D1 refactor).
   - `test/site`: audit-fixes 46/46 (new F3/F6/F9 tests), staff 94/94
     (new mounted-dashboard RETRYING-paint test), kiosk +
     audit-fixes-2026-12-12 66/66 (fixtures bumped to server-shape
     idempotency keys), audit-fixes-2026-12-13 3/3 (F11/F12/F7).
3. Review loop (max-thinking Muse Ember reviewer, fresh context):
   - Round 1: CHANGES (D1 should, D2 blocker, D3–D6 nits) → ignore-check
     triage (D1/D2/D4/D6 must-fix; D3/D5 ignorable) → all fixed.
   - Round 2: CHANGES (D4 blocker — the round-1 guard over-fired; fixed
     soundly with pepper-gated narrowing + full-scan fallback + the
     requested regression test; R1 nit ignored per triage).
   - Round 3 (diff-only): **SHIP**. D4 verified resolved independently
     (incl. the cross-env case by inspection/manual run). Two non-blocking
     nits noted (N1 pre-existing write-path env coupling behind a narrow
     race; N2 test-comment overclaim — comment softened in this commit).
