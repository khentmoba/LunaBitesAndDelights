# Follow-up audit fixes — customer deadlines, staff-hint timeout, ci retry (2026-12-11)

A same-model (Muse Ember 1.1, max thinking) read-only audit of HEAD
`1c23291` re-verified the money paths clean (pricing, idempotency,
webhook/settlement, staff auth, notification delivery all fail-closed)
and found one new defect class: the staff deadline fix from the prior
round never reached the customer-facing callables. This change fixes
every code-fixable finding. Production-gated items (index/TTL deploys,
backfills, `STAFF_PIN_PEPPER` provisioning, App Check enforcement,
GCash enable) stay untouched per `docs/DEPLOYMENT_STATE.md` §8.

## Findings fixed

- **Customer client deadlines < server timeouts (reliability).** Every
  public callable runs with `timeoutSeconds: 120` on the server, but the
  browser gave up at 15–60s, so a slow cold instance could commit after
  the client reported failure — a spurious first-tap failure on the live
  cash order path (idempotency deduped the retry; data loss was not
  possible). Fixed, mirroring the staff 150s convention
  (`CODING_STANDARDS.md` "client outlives server"):
  - `placeOrder` 45 → 150 (`app/src/kiosk/order.ts`)
  - `submitFeedback` 45 → 150 (`app/src/kiosk/feedback.ts`,
    `app/src/storefront/note-dialog.js` abort 45000 → 150000)
  - `verifyCheckoutPayment` 45 → 150 ×2 and `createCheckoutSession`
    60 → 150 (`app/src/pages/kiosk/gcash.astro`; GCash is dormant, so
    this gates any enable)
  - `getOrderStatus` 15 → 30 (`app/src/kiosk/receipt-status.ts`; the
    read-only poller stays short of 120s so Refresh is never wedged —
    transient-timeout backoff is the correct UX there)
  Proof: `test/site/audit-fixes.test.mjs` "customer callables outlive
  their 120s server timeouts on every client path" (all six sites) plus
  the three updated 45s/60s pins in `test/site/kiosk.test.mjs`.
- **`hasStoredStaffUser()` hang (reliability).** A wedged IndexedDB
  request that never fires a callback left the promise pending forever,
  deferring checkout's `pendingCart` reconciliation. Added a 2s deadline
  racing to `false` (`app/src/kiosk/staff-hint.ts`). Proof: silent-request
  case in `test/site/kiosk.test.mjs` settles `false` within 3s.
- **`paymongoWebhookSecret` entry-point export (reliability, dormant).**
  The secret was bound on the webhook via a deep import but never
  re-exported from `functions/src/index.ts`; firebase-tools discovers
  secrets through the entry-point module graph, so the deployed webhook
  may lack `PAYMONGO_WEBHOOK_SECRET` (every delivery would 500 and
  verified money would never settle — only bites when GCash is enabled).
  Exported from the entry point. Proof: `test/site/audit-fixes.test.mjs`
  "paymongo webhook secret is exported from the functions entry point".
  Confirm the live binding with `npm --prefix functions run
  check:prod-config` before any GCash enable (needs prod credentials).
- **Local CI `ENOTEMPTY` flakes (reliability/tooling).** Parallel
  `npm ci` steps on Windows fail intermittently with
  `ENOTEMPTY ... rmdir '...\node_modules\<pkg>'` under AV/indexer locks.
  `tool/ci-local.mjs` now retries every `npm ci` once after a 3s pause
  (`NPM_CI_RETRY_ATTEMPTS` / `NPM_CI_RETRY_DELAY_MS`, exported for tests):
  the runJob steps, the `--setup-only` installs, and the root bootstrap.
  Linux GitHub CI is unaffected (unaffected by the locks). Proof:
  `test/site/ci-local.test.mjs` constants pin; `npm run ci -- --fast`
  green twice.

## Deliberately not changed (owner-gated, tracked in DEPLOYMENT_STATE §8)

- Deploy `firestore.indexes.json` + run derived-views /
  payment-exception backfills (code-side fallbacks are bounded).
- Provision `STAFF_PIN_PEPPER`, then bind + deploy.
- App Check enforcement after Console token metrics.
- GCash enable/retire decision; GCash enable is now gated on the
  deadline fixes above, the PayMongo sandbox E2E (§8), and the live
  `PAYMONGO_WEBHOOK_SECRET` binding check.

## Checks run (this change)

- Red-first: the five new/updated pins failed before the fixes
  (verified in-session), then passed after.
- `npm --prefix functions run build` + `npm --prefix functions test`:
  all pass; `npm --prefix functions run lint`: exit 0.
- `npm --prefix app run check`: 0 errors, 0 warnings, 6 hints;
  `npm --prefix app run lint`: pass; `npm --prefix app run build`:
  20 pages built.
- `node --test "test/site/*.test.mjs"`: 307 pass, 0 fail.
- `npm run ci` (full local gate incl. rules/derived emulators + e2e)
  and `npm run e2e`: see the PR body / `.ci-local.txt` for the
  attributed run; the component runs above are green in-session.
