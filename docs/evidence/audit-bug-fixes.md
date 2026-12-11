# Audit bug fixes — end-to-end validation evidence

Branch `t3/fix-bugs-performance-and-reliability` @ `1d8fb86`, base `3b41512` (PR #201 merge). Three fixes from a read-only audit, each proven by a regression test that fails pre-fix and passes post-fix.

## 1. KDS truncated-live poll chain stalls after an offline→online blip

- Fix: `app/src/staff/kds-feed.ts` — `setOffline(false)` re-arms the poll via `pollingEngaged()`/`scheduleNextPoll()` when truncated-live polling is engaged, mirroring `setHidden`.
- Test: `test/site/staff.test.mjs` — "createKdsFeed truncated-live poll chain survives an offline blip" (fake clock, truncated live snapshot → `setOffline(true)` → advance past the truncated backoff deadline (40s) so the timer fires offline → `setOffline(false)` → advance → assert `call` invoked again with no doc-change event).
- Observed: FAIL pre-fix ("truncated-live poll resumes after the offline blip without a doc change"), PASS post-fix. Full file 93/93.

## 2. PIN login falls back to one shop-wide lockout bucket when no client IP is derivable

- Fix: `functions/src/auth/verify_staff.ts` — when `clientIpFromRequest` returns `''`, `pinRateKey` is `null` and the per-IP `checkRateLimit`/`recordLoginFailure`/`clearLoginAttempts` calls are skipped; the global PIN attempt (120/15min) and failure (20/15min) budgets still apply. With an IP, behavior is unchanged.
- Test: `functions/test/staff_auth.test.js` — "verifyStaff PIN login without a derivable client IP is not locked out shop-wide by the shared bucket" (callable seam `.run()` with a fake Firestore: 5 no-IP bad PINs → 6th correct PIN succeeds, no `login_attempts` doc written; with an IP, 5 bad PINs → `resource-exhausted`).
- Observed: FAIL pre-fix (6th call rejected `resource-exhausted` from the shared bucket), PASS post-fix. Full file 31/31.

## 3. Backfill post-write drift abort leaves derived views overwritten with a stale snapshot

- Fix: `functions/scripts/backfill-derived-views.js` — scan extracted to `scanOrders`; the apply path loops up to 3 attempts, rescanning and rewriting when the post-write fingerprint drifts; `stats_meta/dailyStats` is marked only after a clean post-write fingerprint. Pre-write drift still aborts before any write.
- Tests: `functions/test/audit_fixes.test.js` — REL-03b (drift during writes → rescan/rewrite → `stats_meta` marked once, `writerSets >= 2`) and REL-03d (drift on every attempt → throws after exactly 3 attempts, `stats_meta` never marked, 9 order reads). REL-03 (pre-write abort, nothing written) unchanged and passing.
- Observed: FAIL pre-fix (REL-03b threw `orders changed during the backfill write`; REL-03d resolved instead of rejecting), PASS post-fix.

## Full CI

`npm run ci` — all 15 executed steps pass: functions TypeScript build, app Astro type check, lint (both), storefront prod build, functions unit tests (379), storefront tests, Firestore rules tests (emulator), derived-views tests (Functions + Firestore emulators), real-Chrome E2E order+staff flows. The service-worker cache-bump guard and PR-proof check run on the PR (locally skipped, no PR context).

## Review

Review loop round 1 (fresh reviewer, same model at max thinking): VERDICT SHIP. D1/D2 triaged ignorable; D3 (duplicated REL-03c test) fixed by dropping the duplicate.
