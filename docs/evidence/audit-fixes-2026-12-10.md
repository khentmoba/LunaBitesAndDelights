# Audit fixes — 2026-12-10

Eight findings from a read-only audit (same-model, max-thinking subagent), fixed and verified end-to-end. No critical pricing/auth bypass found; these are narrow edges.

## F1 (bug, high) — Split-mode Telegram delivery lost itemized text

`sendDeliveryNotification` in `functions/src/orders/send_notification.ts`: when the photo leg succeeded but the text leg failed, photo-only chats were merged into `deliveredChatIds`, so the retry (`photoAlreadySent` branch) skipped them and the itemized text never arrived. Split mode (`message.length > 1024`) now: (a) persists `photoSent` in the partial-photo-error path too, and (b) rethrows text-leg errors untouched so photo-only chats stay undelivered-but-photo-persisted and the retry sends them text only.

Tests: `LU-SPLIT-2` (photo success + text failure → retry text arrives, photo not resent), `LU-SPLIT-3` (partial photo error persists `photoSent`, photo-only chat out of `deliveredChatIds`).

## F2 (reliability, high; GCash dormant) — Webhook dropped paid events on 404 lookup

`paymongoWebhook`: a verified `payment.paid` (and `payment.failed`) event whose session lookup returned 400/404 acked 200, permanently dropping verified money under PayMongo replication lag. Both branches now return 500 so PayMongo redelivers; settlement/`markOrderPaymentFailed` are idempotent. Tests mirror the paid twin for both event types (`csrf_lagging_failed` case included).

## F3 (reliability, medium; prod-gated deploy) — Prod-config asserts declared indexes/TTL

`functions/scripts/check-prod-config.js` now loads `firestore.indexes.json` and flags missing/not-READY composite indexes and non-live TTL overrides in `evaluateProdConfigHealth` (fails closed if the declared file is unreadable). Live indexes have the API-appended `__name__` field stripped on both sides so signatures match. The actual `firebase deploy --only firestore:indexes` remains an owner-coordinated prod step (see `docs/DEPLOYMENT_STATE.md` §8); `--strict` now surfaces it.

## F4 (perf, medium) — Slim menu 404 re-downloaded the full photo doc

`fetchMenuConfig` negative-caches a missing doc (404) for 60s per endpoint, so an unseeded `config/menuPublic` no longer re-downloads + re-parses the ~900KB full doc on every cold load. `bypassCache` callers still re-probe immediately. Server-side seeding of `menuPublic` remains an owner prod step (§8 P3); the code now degrades gracefully until then.

## F5 (reliability, medium) — Staff bind-retry ladder exhausted permanently

`bindWithRetry` in `app/src/staff/session.ts`: on ladder exhaustion the attempt counter now resets, so a later mount retries the bind instead of reading an undefined delay forever. Test drives the real ladder with fake timers (attempts 1→4 exhausted → remount = 5).

## F6 (bug, low) — Inactivity watcher died on `showModal()`

`watchInactivity` now catches `InvalidStateError` (another modal open) and re-arms a 1s retry; the reset prompt appears once the other dialog closes. Test: blocked modal → no throw, dialog opens after unblock.

## F7 (reliability, low) — Silent `.catch(() => {})` on best-effort refunds/deletes

Warn-logged with context at `place_order.ts` (rate-slot refund), `feedback/notes.ts` (rate-slot refund), `expire_unpaid.ts` (sweep-cursor delete), `create_checkout.ts` (lease release), `daily_report.ts` (guard persist). Semantics unchanged (still best-effort).

## F8 (bug, low) — Unescaped date values in lifetime range dialog

`reports.ts`: `start`/`end`/`today` are now passed through `esc()` per `CODING_STANDARDS.md`.

## Verification

- `npm run ci` — all 14 executed steps pass (functions build/lint/unit, site build + 282 site tests, rules + derived-views emulator suites, e2e order/staff/fees/nav).
- New/changed tests: telegram LU-SPLIT-2/3, webhook paid+failed 404→500, prod-config index/TTL health (incl. `__name__` fixture), menu negative-cache, session ladder reset, inactivity modal retry; hardening baseline tightened to exactly 3 `onPhotoSent` persist sites.
- Review: two-round review-loop (SHIP round 2; D1 blocker + D2–D4 nits fixed, D5/D6 ignored with triage, D7/D9 nits fixed after triage, D8 ignored).

## Not in this PR (owner/prod steps, unchanged)

- `firebase deploy --only firestore:indexes` (composites + TTL) — §8 REL-01/02/03, PERF.
- Seed `config/menuPublic` (§8 P3) — F4 negative-cache covers until then.
- GCash enable/retire decision (§8) — F2 lands before enablement.
- Staff `ui.ts` `showDialog` unguarded `showModal()` (review D5, deferred follow-up).
