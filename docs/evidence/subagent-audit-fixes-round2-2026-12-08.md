# Subagent audit fixes — round 2 (2026-12-08)

A same-model subagent at max thinking audited the repo for bugs, performance,
and reliability issues (read-only; 3 medium + 6 low, no critical/high).
Disposition of every finding:

| # | Finding | Disposition |
|---|---------|-------------|
| 1 | Feedback Telegram reconciler starved by 50 exhausted notes (`functions/src/feedback/notes.ts`) | **Fixed.** Sweep now cursor-pages `telegramSent == false` (bounded 500-doc scan) collecting up to 50 retryable notes, so attempt-capped notes cannot occupy every sweep. Regression test with 55 exhausted notes ahead of a retryable one. |
| 2 | Storefronts download the full menu-config doc incl. base64 photos every load | **Fixed.** Server writes a slim `config/menuPublic` projection (same `items`; `customItems` without `imageDataUrl`, with a `hasImage` flag) in the same transactions as `menuOverrides`. Both storefronts read the slim doc, falling back to the full doc until the first post-deploy mutation writes it. Home-page custom photos load lazily from the full doc on first peek (`data-photo-pending` → `window.__lunaLoadMenuPhotos`); the menu page needs no photos. Kiosk/staff still read the full doc. |
| 3 | Menu-manager photo compression could attach to a different form/item (`app/src/staff/menu-manager.ts`) | **Fixed.** Dedicated `photoSeq` captured per pick and bumped on open/close/clear/re-pick; stale compressions are dropped, mirroring the existing form-generation guard. |
| 4 | Partial transient Telegram delivery marked a feedback note sent | **Fixed.** `deliverFeedbackTelegram` returns false for non-permanent errors (reconciler retries, bounded by the attempt cap); permanent-only partials still count as sent. Tests updated/added for both. |
| 5 | Concurrent menu mutations could apply out of order and revert in the UI | **Fixed.** All menu mutations (price/stock, custom save, delete) serialize through `createSerialQueue()`; unit test covers order + rejection recovery. A synchronous queued flag drops double form submits. |
| 6 | Credential-reset script duplicate-PIN scan capped at 50 accounts (`functions/scripts/reset-staff-credentials.js`) | **Fixed.** Uses `fetchAllStaffAccountDocs` (500-account paging) like PIN login. Test with the PIN owner as account #60. |
| 7 | Backfill fingerprint race window (`functions/scripts/backfill-derived-views.js`) | **Fixed (hardening).** After `writer.close()`, the script re-fingerprints and refuses to mark `stats_meta/backfilledAt` if orders drifted during writes, converting silent staleness into an explicit rerun. Test covers the post-write drift path. |
| 8 | Dormant GCash retry path discarded contact-detail corrections (`app/src/kiosk/checkout-submit.ts`) | **Fixed.** The pending-doc GCash path now still calls `placeOrder` with the same idempotency key (server dedupes and persists corrected contact while Pending) and uses server-returned contact fields for the receipt. Test covers key reuse + corrected receipt. Currently unreachable (GCash tile disabled); fixed so enabling GCash does not reintroduce it. |
| 9 | Site tests lean on fixed sleeps / source-regex assertions | **Declined.** Speculative: no flake observed, CI green. The 10–60 ms waits are event-loop ticks after synchronous dispatches in fake-DOM tests, not network waits; converting dozens of call sites risks destabilizing the suite for no observed failure. New tests added here follow behavior-over-regex. Revisit if CI flakes appear. |

## Validation

- `npm --prefix functions run build` — clean (one typing fix round).
- Targeted functions tests (`feedback_notes`, `menu_overrides`,
  `staff_credentials_script`, `staff_auth`, `audit_fixes`): 64 pass.
- Targeted site tests (`kiosk`, `audit-fixes`): submit-pipeline, queue, and
  endpoint tests pass (one pre-existing built-HTML read needed `build/app`).
- `npm run ci -- --job=site --fast` — PASS (Astro check, lint, build, tests).
- `npm run ci -- --job=functions --fast` — PASS (tsc, lint, unit tests).
- Full `npm run ci` (includes rules + emulator E2E) run before PR.

## Decisions

- Slim-doc rollout uses full-doc fallback in the storefront scripts, so
  deploying the app before the functions (or before any staff mutation)
  cannot blank live prices/custom items.
- Feedback partial-delivery fix accepts bounded duplicate delivery to
  already-delivered chats on retry (cap: 5 attempts) rather than storing
  per-chat delivery state on notes.
- No `firestore.rules` change: `config/{docId}` is already public-read /
  client-write-denied, and the slim doc is written server-side only.
