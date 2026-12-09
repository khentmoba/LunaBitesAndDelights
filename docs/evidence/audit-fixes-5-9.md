# Audit fixes 5–9 — backend and tooling evidence

Code commit under test: `92f5b61` on base `730db2d`
(branch `t3/bug-perf-reliability-audit-fixes`), plus this evidence-docs
commit.
Scope: five of the ten findings from the same-model audit subagent.
Findings 1–4 stay prod-gated (rules deploy, PIN pepper, KDS indexes,
App Check enforcement) per `docs/DEPLOYMENT_STATE.md`. Finding 6
(`paymentExceptions` TTL override) stays a deploy-time step; see below.

## Checks run

```
$ npm run ci
PASS  functions › TypeScript build (functions)
PASS  functions › Lint (promise checks) (functions)
PASS  functions › Unit tests (functions)              # 261 pass
PASS  functions › Fail on high/critical runtime vulnerabilities
PASS  rules › Firestore rules tests (emulator)
PASS  rules › Derived views tests (Functions + Firestore emulators)
PASS  site › Astro type check (app)                   # 0 errors, 4 hints
PASS  site › Lint (promise checks) (app)
PASS  site › Build the storefront (app)
PASS  site › Storefront tests (.)                     # 244 pass
PASS  e2e › E2E order + staff + fees + nav flows (emulator, real Chrome)
all 14 executed step(s) passed; 9 skipped
```

`npm run test:site` (full site suite) also passes 244/244 against the
rebuilt output. Local CI log: `.ci-local.txt` at `92f5b61`.

## Fixes and their proof

### 5. Daily report dropped the last 5 minutes of each day

`dailySalesReport` now runs at `5 0 * * *` (00:05 PHT) and aggregates
`previousPhtDateLabel(scheduledReportDate(event.scheduleTime))`.
A retry stays anchored to the scheduled fire time, so the report
covers one complete PHT day. Claim/dedupe keys by that date.

Proof: `functions/test/hardening_baseline.test.js` —

- `the 00:05 PHT run reports the previous complete day, including month and year boundaries`
  asserts Nov 24 00:05 → Nov 23, month/year/leap boundaries, and that a
  retry 15 minutes late still reports the scheduled day.
- `report retries, photo idempotency, cache TTLs and reconciler headroom are guarded`
  now matches `previousPhtDateLabel(scheduledReportDate(event.scheduleTime))`.

### 6. `paymentExceptions` TTL override (deploy-time, deliberately deferred)

`paymongo.ts` writes `expireAt` on every exception record. Whether the
TTL override exists in `firestore.indexes.json` is governed by the
`hardening_baseline` invariant: TTL overrides exactly cover
`expireAt` writes. Adding the override ahead of a coordinated deploy
breaks that invariant and the indexes drift check, so the override
ships with the deploy-time batch (SEC-02 rules delete + KDS
composite indexes) after the reconciliation queue check in
`DEPLOYMENT_STATE.md` §8. Growth is bounded by incident count, not
user volume.

Proof: `firebase config TTL overrides exactly cover Firestore expireAt writes`
passes on this diff with `firestore.indexes.json` unchanged.

### 7. Ops drift/config scripts hung on stalled fetches

`getJson` in `check-firestore-rules-drift.js` (shared by the indexes
drift script) and `postJson`/`getApiKeys`/`getFirebaseAuthConfig` in
`check-prod-config.js` now pass `AbortSignal.timeout(30_000)`. A
stalled connection fails with a `TimeoutError` diagnostic instead of
burning the scheduled job until its outer timeout.

### 8. Prod-config checker called an unrestricted key "covered"

`missingRequiredReferrers` returns both required referrers when
`allowedReferrers` is absent or empty, and `evaluateProdConfigHealth`
names the unrestricted case explicitly. `allowsCanonicalHosts` stays
false, so `--strict` fails loudly.

Proof: `functions/test/prod_config.test.js` —

- `missingRequiredReferrers treats an unrestricted key as missing both required referrers`
  covers `{ restrictions: {} }` and an empty `allowedReferrers` array.
- The restricted-key tests still pass (missing hosts flagged, bare and
  scheme-prefixed canonical referrers accepted).
- `evaluateProdConfigHealth` cases in `audit_fixes.test.js` still pass.

### 9. Storefront CSP allowed `'unsafe-inline'` scripts

Global `script-src` in `firebase.json` drops `'unsafe-inline'`.
Storefront JS now ships as Astro bundles:

- Verbatim module files under `app/src/storefront/` (`home.js`,
  `menu.js`, `sticky-bar.js`, `note-dialog.js`, and the extracted
  IIFEs) imported from processed `<script>` blocks. Module files stay
  `.js`, so `astro check` reports 0 errors.
- The lite probe is `app/public/lite-probe.js`, loaded render-blocking
  in `<head>` before the inline stylesheet. `data-lite` is set before
  first paint, same ordering as the old inline probe.
- `NOTE_DIALOG_CSS` stays build-time inlined via `?raw` in
  `app/src/storefront/inline.ts`; only the JS constants were removed.
- Strict routes (`/kiosk/**`, `/staff/**`, `/payment/**`) keep their
  separate CSP. JSON-LD and speculation-rules blocks are
  non-executable data blocks and are exempt in the hosting test.

Proof:

- `test/site/hosting.test.mjs` asserts the global `script-src` has no
  `'unsafe-inline'` and no executable inline `<script>` on `/` or
  `/menu/`.
- `test/site/app.test.mjs`, `feedback.test.mjs`, and
  `menu-overrides.test.mjs` eval the built bundles (recursive ESM
  inliner) instead of the last inline script. The 244-test site suite
  passes, covering sticky bar, reveals, map swap, tally, overrides
  fetch, and the note dialog against the exact served code.
- `test/site/audit-fixes.test.mjs` asserts the photo-loader backoff
  strings in `home-overrides.js` / `home-tally.js`.
- Before/after screenshots at 390/768/1440 for `/` and `/menu/`
  pixel-diffed: visually identical (sub-pixel antialiasing noise in
  photo/stamp crops only). After shots:
  `docs/evidence/csp-bundles/` on the `evidence` branch.

## Deploy notes

- Finding 9 takes effect when the hosting config deploys with the
  merged change: `firebase deploy --only hosting` (owner-run per
  `DEPLOYMENT_STATE.md`). No functions deploy needed for 5, 7, 8, 9
  beyond the normal merge pipeline.
- Findings 1–4 and the `paymentExceptions` TTL override remain a
  separate owner-coordinated deploy batch.
