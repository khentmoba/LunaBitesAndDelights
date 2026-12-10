# Audit fixes: draft guard, server receipt time, payment-exception resolve (2026-12-10)

Follow-up to the scheduled bug/performance/reliability review (12 findings).
Code-only fixes landed here; production-gated items (legacy `pasugo_*` rules,
missing indexes/TTL, App Check, PIN pepper) stay in `docs/DEPLOYMENT_STATE.md`
§8 for a coordinated owner-approved deploy.

## Fixes

1. **Checkout draft validation (#1).** New `normalizeDraft` in
   `app/src/kiosk/handoff.ts` mirrors `validReceipt`: string fields capped,
   enums defaulted, out-of-range coordinates lose their pin, fees normalized
   via `normalizeFeeList`. Wired into checkout `restore()`, the map page
   (init + confirm base), and the GCash cancel path. `reverseGeocode` now
   returns empty on non-numeric coordinates instead of throwing on
   `lat.toFixed`, and the map `confirm()` resets its loading state in a
   `finally`. Tests: corrupt-draft cases in `test/site/kiosk.test.mjs`.
2. **Smoke probe (#2).** `getPaymentExceptions` (and the new
   `resolvePaymentException`) added to the post-deploy probes in
   `.github/workflows/firebase-hosting-merge.yml`.
3. **Callable timeouts (#3).** `getCustomerFeedback` and
   `triggerManualReport` now run with `timeoutSeconds: 120` like the other
   long callables, so the server is not killed at the client deadline.
4. **Actionable server messages (#4).** `invalid-argument` responses whose
   wording matches a small allowlist (order ceiling, fee rules, phone,
   delivery pin/address, invalid type/payment) pass through verbatim in
   `checkout-submit.ts`; price wording still drives the cart resync.
5. **Credential script (#5).** `parseArgs` throws on a missing flag value
   instead of silently falling back to env credentials.
6. **Stats keys (#6).** `statsItemKey` now swaps `.` `/` `~` `*` `[` `]`
   and neutralizes `__...__` keys. Built-in keys are unchanged; display
   names are stored separately. Emulator probe: the Firestore emulator
   accepted dotted/reserved keys, so the rejection was not reproduced
   locally; the sanitizer is harmless either way and keeps prod writes safe
   if the emulator is looser than production.
7. **Test hygiene (#7).** Removed two `assert.match` checks over TypeScript
   source in `hardening_baseline.test.js`. The webhook failed-attach path
   (log + record + `200 OK`) is now covered by a real handler test in
   `payment_reconciliation.test.js`; the staff timing path is covered by an
   unknown-user vs wrong-password equivalence test in `staff_auth.test.js`.
8. **Payment-exception queue (#8).** New staff-only `resolvePaymentException`
   callable (`resolveException` core in `paymongo.ts`): only OPEN →
   RESOLVED, stamps `resolvedBy`/`resolvedAt`, terminal like the writer.
   Dashboard shows an opt-in PAYMENT EXCEPTIONS card (only when entries
   exist) with MARK RESOLVED. Covered by unit tests and the staff E2E.
9. **Receipt time (#9).** `placeOrder` returns additive `timestampMs` on all
   five paths (new orders: `nowTs`; dedupe paths: stored timestamp via
   `storedTimestampMs`). The kiosk renders it in Asia/Manila and falls back
   to device time when absent.

## Validation

- `npm --prefix functions test` — 291 pass / 0 fail.
- `npm run ci` (full) — all 14 executed steps passed (site, functions, rules emulator, derived views, E2E).
- `npm run e2e -- order staff` — PASS (order 8.1s, staff 11.8s).
- `npm run e2e -- staff --out=docs/evidence` — PASS; new
  `payment exception` + `payment exception resolved` steps in
  `docs/evidence/ts-staff-e2e.json`, screenshot
  `ts-staff-e2e-payment-exception-1440.png` (published to the `evidence`
  branch for the PR body).

No rules, indexes, secrets, or App Check changes. The resolve path keeps
the writer's original `expireAt`, so no new TTL collection is introduced.
