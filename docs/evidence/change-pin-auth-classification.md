# Change-PIN dialog: wrong current password no longer reads as session expiry

## Finding

`updateStaffPin` throws `permission-denied` ("Invalid current password",
`functions/src/auth/verify_staff.ts:760`) for a mistyped current password.
`classifyStaffError` (`app/src/staff/call.ts`) mapped *every*
`permission-denied`/`unauthenticated` to `kind: 'auth'` and discarded the
server message, so the Change PIN dialog treated a routine typo as session
expiry: it closed itself, dropped the typed new PIN, and snacked "Staff
session expired (permission-denied). Please sign in again." even though no
sign-out occurred. The dialog's own comment stated the opposite intent.

Fix: `classifyStaffError` gains an optional `signedInMessages` allowlist.
An auth-code failure whose server message matches an allowlisted entry is
downgraded to `kind: 'rejected'` (inline message, no sign-out) and keeps the
raw server message; true expiries (`unauthenticated`, "Session revoked",
"Staff access required") stay `kind: 'auth'` and now also carry
`serverMessage`. The PIN dialog passes
`signedInMessages: ['Invalid current password']`. Server code unchanged.

## Proof

New regression test `updateStaffPin wrong current password stays inline;
real expiry stays auth` in `test/site/staff.test.mjs` (seam-level, via
`createStaffCaller` with a stubbed invoke):

- Red on old code: `AssertionError: 'auth' !== 'rejected'` at
  `staff.test.mjs:609` (fix stashed, test run, fix restored).
- Green with fix: wrong password → `{ kind: 'rejected', message: 'Invalid
  current password' }` with zero sign-outs; "Session revoked" →
  `{ kind: 'auth', serverMessage: 'Session revoked. Sign in again.' }`.

Full local validation (`npm run ci` on the fix commit before the two review
nits — empty-string guard and test rename — were applied; both re-verified
after with the targeted tests + `astro check`):

- All 15 executed steps PASS: gitleaks secret scan; functions TypeScript
  build, promise lint, unit tests; app `astro check` (0 errors), promise
  lint, Astro build; storefront tests; Firestore rules emulator tests;
  derived-views emulator tests; E2E order + staff + fees + nav flows in real
  Chrome against emulators.
- Targeted re-run after the nit fixes: both seam tests pass; `astro check`
  0 errors, 0 warnings, 6 hints.

## Audit context

Found by a read-only audit (bugs / performance / reliability) over
`functions/src/**`, `app/src/**`, rules, indexes, and both service workers.
That audit substantiated this one bug and no remaining performance or
reliability findings in code; pricing, fees, idempotency, payments, XSS
sinks, and rules were all verified sound. The remaining tracked items in
`docs/DEPLOYMENT_STATE.md` §8 (STAFF_PIN_PEPPER provisioning, App Check
enforcement, GCash enable/retire) are owner-gated production decisions and
are untouched here.
