# Scheduled-task audit fixes — end-to-end validation evidence

**Date:** 2026-12-13
**Source:** read-only subagent audit (same model, max thinking) of branch
`t3/fix-bugs-performance-reliability-improvements-4` @ `d7c41f20`, followed by
parent fixes and this validation record. Perf category: no material findings
(bounded and verified by the auditor). One P2 reliability gap and two P3 items
were fixed; everything the auditor flagged is fixed below.

## Fixes

1. **P2 reliability — post-deploy smoke now verifies scheduled/trigger functions.**
   `.github/workflows/firebase-hosting-merge.yml` gains a read-only step after the
   HTTP smoke: `firebase functions:list --json` must contain `dailySalesReport`,
   `reconcileOrderNotifications`, `reconcileFeedbackTelegram`,
   `expireStaleUnpaidOrders`, and `onOrderWritten`, else the deploy fails before
   Hosting ships. Previously a dropped export/secrets binding deployed green
   while Telegram alerts and the KDS mirror silently went stale.
2. **P3 reliability (speculative) — webhook timeout parity.**
   `functions/src/payments/webhook.ts`: `paymongoWebhook` gains
   `timeoutSeconds: 120`, matching every sibling callable (was the 60s platform
   default; worst case is PayMongo fetch + settlement transactions under
   contention; timeout already yielded an idempotent redelivery).
3. **P3 bug (cosmetic, auditor-confirmed by reading) — dashboard loading flag.**
   `app/src/staff/dashboard.ts`: `loadExceptions` now clears `exceptionsLoading`
   only below the seq guard, so a superseded call no longer leaves the painted
   RETRYING state cleared early. Self-healed before; now correct by construction.

## Validation (executed 2026-12-13, this branch)

- `npm --prefix functions run build` — pass (tsc clean).
- `npm --prefix functions test` — **403 pass / 0 fail** (includes webhook suite).
- `functions:list` assertion logic (node): all five names matched in a
  real-shape synthetic listing (`{status:"success", result:[{id:<fn>}, …]}` —
  the pinned firebase-tools 15.15.0 v2 endpoint shape carries `id`, not
  `name`); typo negative control (`dailySaleReports`) correctly did not match;
  workflow step present. (Round-1 review caught the initial `"name"` grep
  against an invented fixture; fixed to `"id"` and re-validated here.)
- Dashboard seq-guard simulation (node): old order reproduced the early-clear
  (`BUG`); new order keeps the flag set when superseded (`FIXED`) and clears
  normally for the latest call (`ok`).
- `git diff --numstat`: 3 files, +31/−2 (workflow 23/0, dashboard 4/1,
  webhook 4/1, incl. comments).

## Not run locally (environment)

- `npm --prefix app run build` fails locally with `'astro' is not recognized` —
  `app/node_modules` is absent/locked in this Windows worktree (the same
  `ENOTEMPTY` lock class the auditor hit during `npm ci`). GitHub `pr-checks.yml`
  (site + E2E) is authoritative; the dashboard change is a 3-line guard reorder
  inside existing code with no new syntax/imports.
- Live `functions:list` against prod was not run locally (no service-account
  credentials in this environment); the workflow step runs with the deploy
  credentials immediately after the functions deploy and before Hosting.

## Deliberately not touched (per AGENTS.md / docs/DEPLOYMENT_STATE.md)

- `firestore.rules`, any `firebase deploy`, `enforceAppCheck` enablement,
  `STAFF_PIN_PEPPER` provisioning/binding, GCash enable/retire, and backfill
  re-runs — all require explicit user instruction; none were needed for these fixes.
