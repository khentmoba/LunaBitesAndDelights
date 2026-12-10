# Audit fixes — KDS sentinel, callable timeouts, stale-event deferral (2026-12-10)

Branch: `t3/audit-and-fix-bugs-performance-reliability-1` (base `da5d760`).
Subagent audit (same model, max thinking) found 3 issues: 1 medium (bug),
2 low (reliability). No critical/high. Suspected-but-correct-by-design areas
(pricing, auth, transactions/idempotency, XSS, polling/listeners, service
workers/hosting) were excluded with evidence. All 3 fixed, no UI change.

| ID | Sev | Finding | Fix |
| --- | --- | --- | --- |
| F1 | medium (bug) | KDS ordered fast-path truncation sentinel could never fire: query limits to `maxDocs + 1` but truncation compared against that same limit (`functions/src/orders/kds.ts`). A real Firestore query never returns more docs than its limit, so overflow silently dropped older tickets with `truncated: false` once the `(status, ts)` index deploys — no partial-board banner, no adaptive poll backoff. The existing unit test masked it (fake ignored `limit()`). | Ordered path now detects overflow by hitting the sentinel (`docs.length > maxDocs`) and serves the newest page with `truncated: true` (real Firestore `orderBy(ts desc)` + `limit(maxDocs+1)` is already the newest subset). Unordered fallback keeps the scan-budget comparison and its fallthrough to the ts-ordered paged scan. New limit-respecting sentinel test; the two pre-existing fallthrough scenarios now simulate the missing-index window explicitly (see Validation). |
| F2 | low (reliability) | `submitFeedback` and `verifyCheckoutPayment` relied on the 60s platform default while siblings declare 120s (`functions/src/feedback/notes.ts`, `functions/src/payments/verify_payment.ts`). `submitFeedback` awaits Telegram delivery after saving (worst case ~31.5s retries + extra ~10s request + persist backoff on a cold instance can approach/exceed 60s); `verifyCheckoutPayment` settles against PayMongo. | `timeoutSeconds: 120` on both callables, matching siblings. Pinned in the existing `TIMED_CALLABLES` table in `functions/test/menu_overrides.test.js` (shared 120s assertions now cover 12 callables). |
| F3 | low (reliability) | Stale-event Telegram deferral (`functions/src/orders/derived.ts`) skipped kitchen/payment delivery when the event was >10m old, deferring to the scheduled reconciler — but the reconciler only scans a 6h lookback, so an event first delivered >6h late would never alert automatically. | Removed the age-based skip (`MAX_TELEGRAM_RETRY_AGE_MS`, `notifyTooOld`): the atomic claim in `deliverNotificationOnce` already prevents double-sends, so delivery is attempted regardless of event age. Stale (>10m) kitchen retries re-read the order first (`resolveTelegramAlertOrder`): missing or Completed/Cancelled orders are skipped (mirroring the reconciler's L1 re-read), still-active orders alert with fresh data, and a read failure falls back to the snapshot. Stats/mirror writes were never age-gated and are unaffected. Review-loop D1 triage: fix required (see Validation). |

## Validation

- `npm --prefix functions test` — 335 pass, 0 fail (was 332 before this
  round: +2 pinned timeouts, +1 limit-respecting sentinel scenario inside
  the existing C2+B7 test, +2 missing-index variants of the pre-existing
  fallthrough scenarios, +1 `resolveTelegramAlertOrder` stale-retry test).
  The two fallthrough scenarios now throw the missing-index error on the
  ordered query so they exercise the unordered truncation fallthrough they
  were written for; the new sentinel scenario covers the ordered overflow
  path with a limit-respecting fake. The stale-retry test exercises the
  compiled helper directly (fresh passthrough with no re-read; stale
  still-active uses fresh data; stale Completed/Cancelled/missing skipped;
  read failure falls back to the snapshot).
- Review loop (Ember 1.1 max, round 1): CHANGES with D1 [should] +
  D2 [nit]. Triage: D1 `IGNORE: no` (stale-snapshot delivery without a
  fresh terminal recheck) — fixed via `resolveTelegramAlertOrder` above;
  D2 `IGNORE: yes` (raw-length truncated only over-signals banner/backoff,
  safe direction; log wording nit) — declined, recorded here. Round 2
  (diff-only re-review) follows.
- `npm run ci` — see PR checks (includes app check/lint, site tests,
  emulator rules + derived-view suites, emulator E2E order/staff/fees/nav
  in real Chrome). No `app/` change, so no screenshots (AGENTS.md proof
  rule); functions/E2E evidence covers the backend behavior.
- No `app/` change, so no screenshots are required (AGENTS.md: UI changes
  only); the emulator E2E lane provides rendered-flow proof.

## Not covered / follow-ups

- Prod-gated item unchanged: the `(kds_orders: status, ts)` composite index
  stays declared-not-deployed in `firestore.indexes.json`
  (`docs/DEPLOYMENT_STATE.md` §8). F1's fix is safe to land dormant — the
  truncation signaling only becomes live once indexes deploy
  (`firebase deploy --only firestore:indexes`, owner-gated, NOT done in
  this PR).
- Emulator E2E (`npm run e2e`, `e2e:order`, `e2e:staff`) was not re-run
  standalone here; `npm run ci` (which includes the emulator lanes) is the
  gate.
