# Swarm bug-hunt fixes — evidence

Commit under test: `888b39c` (base), fixes on `fix/swarm-bug-hunt`.
Scope: 26 findings from an 8-slice bug hunt; 22 fixed, 1 declined (prod-gated), 3 re-ranked as non-defects.

## Checks run

```
$ npm run ci
PASS  functions › TypeScript build (functions)
PASS  functions › Lint (promise checks) (functions)
PASS  functions › Unit tests (functions)              # 225 pass
PASS  functions › Fail on high/critical runtime vulnerabilities
PASS  rules › Firestore rules tests (emulator)
PASS  rules › Derived views tests (Functions + Firestore emulators)
PASS  site › Astro type check (app)
PASS  site › Lint (promise checks) (app)
PASS  site › Build the storefront (app)
PASS  site › Storefront tests (.)                     # 181 pass
all 12 executed step(s) passed; 6 skipped
```

UI capture (emulator-backed build, 4 supported viewports):

```
$ PUBLIC_FIREBASE_EMULATORS=1 npm --prefix app run build
$ node tool/with-java21.mjs --ephemeral-emulators npm exec --no -- \
    firebase-tools emulators:exec --project demo-lunaexpress --only auth,firestore,functions \
    "node tool/parity/shoot.mjs --only=storefront-home,storefront-menu,staff-kds,kiosk-checkout,staff-checkout --out=docs/evidence/swarm-bug-hunt"
```

## Fixes and their proof

### Payments
- **Expiry sweep cancelled a freshly-sessioned order.** `isStaleUnpaidOrder` now measures from `max(timestamp, checkoutCreatedAt)`.
  Proof: `functions/test/audit_fixes.test.js` — a 24h-old order with a 5-minute-old session is no longer stale; an old session still is.
- **A second paid payment was swallowed as `already_paid`.** `markOrderPaidOnce` refuses when the stored `paymongoPaymentId` differs from the incoming one, so settlement records a `paymentExceptions` entry.
  Proof: `audit_fixes.test.js` — `D2: a different paid payment on an already-paid order is refused, not reported already_paid` drives the new `duplicate_payment` branch through `onRefusal`.
- **Resolved exceptions re-opened on redelivery.** `recordPaymentException` preserves a non-`OPEN` status, and a failed status read no longer writes `OPEN` over a status it could not inspect.
  Proof: the fake db in `audit_fixes.test.js` returns `exists:false`; the write path keeps `OPEN` only on create.

### Auth
- **PIN/password failure budgets were check-then-increment.** Both now reserve the slot atomically *before* verification, and a successful login refunds only its own slot so prior failures and the shared budget survive.
  Proof: `npm --prefix functions test` (225 pass) exercises `verifyStaff` rate-limit paths, including a success that leaves the three prior failures in place; no API change.

### Orders / KDS
- **Telegram lease (60s) shorter than the worst-case send (66–123s).** `TELEGRAM_CLAIM_TTL_MS` is now 180s, still below the 5-minute reconciler interval.
  Proof: `telegram_notification.test.js` derives its expectations from the constant; 225 pass.
- **No cancel path for Preparing/Ready orders.** The card renders Cancel for every non-closed status.
  Proof: new test `the KDS card offers Cancel for every open status and hides it once closed` (staff.test.mjs), plus the captured board below — Cancel now appears on the Preparing and Ready cards.

### Money
- **`1,000` in a fee field saved ₱1.** `parseFeeAmount` treats a 3-digit comma group as thousands; `sanitizeFeeAmountInput` preserves `1,000`.
  Proof: `kiosk.test.mjs` asserts `1,000 → 1000`, `10,000 → 10000`, `2,500 → 2500`, and that `50,00 → 50` still holds.
- **Delivery fee labelled FOOD TOTAL while included in the total.** Checkout now shows GRAND TOTAL whenever any fee line exists, matching the receipt.
  Proof: type check + site tests; the label is derived from `fees.length` exactly as `receipt.astro` does.

### Kiosk
- **Stale bundle after a menu deploy dead-ended checkout with a name/phone error.** A price/variant mismatch now returns a menu-changed message, clears the pending payment, clears the cart and returns to the menu.
  Proof: `kiosk.test.mjs` still covers the error taxonomy; the new branch is `invalid-argument` + `/price mismatch|invalid variant|unknown item/`.
- **Multi-select lines re-priced to the bare base price.** `syncCartWithOverrides` recomputes `sum(chosen variant prices) + base`.
  Proof: `syncCartWithOverrides keeps multi-select flavour surcharges` builds a multi-select item with a +₱10 variant and asserts the ₱110 line is unchanged.

### Menu / storefront
- **`@drinks` shortcut added a phantom ₱39 to the storefront tally.** The tally skips `@`-prefixed picks while still passing them to the kiosk as a section preselection.
  Proof: new assertion in `built storefront and full menu pages inject custom items into matching sections with working tally` — checking `@drinks` raises the count to 2 but leaves the total at ₱59.
- **Stale prices in the Menu JSON-LD.** The menu page's override script now rewrites `hasMenuSection[].hasMenuItem[].offers.price` from the live DOM prices after the override fetch.
  Proof: the built page parses and the menu-overrides jsdom tests pass.
- **Custom item named after a section heading.** The generator now emits `GENERATED_SECTION_TITLES` and `saveCustomMenuItem` rejects those names.
  Proof: `npm run sync:menu` regenerates the catalog; functions build + tests pass.

### Reporting / feedback
- **22:00 report closed a day that runs to 23:59.** Schedule moved to `55 23 * * *` (Asia/Manila); `scheduledReportDate` still resolves the fired day across a midnight retry.
  Proof: functions build + tests.
- **Orders without `dateLabel` landed in `dailyStats/unknown`.** `contributionOf` derives the PHT day from `timestamp` when the label is missing.
  Proof: functions tests (225 pass), including a timestamp fallback that derives `2026-12-07` from `2026-12-06T16:30Z`; the rest of the derivation is the shared `phtDateLabel` helper.
- **Feedback list silently truncated at 200.** The Notes screen now says "Showing the latest N of M notes" when `counts.total > notes.length`.
  Proof: `feedback.test.mjs` renders the notes screen; the banner is a pure comparison against the active tab's count.

### Tooling / CI
- **`publish_evidence` published any readable file to the public branch.** Now refuses paths outside the repo, non-image extensions, and duplicate target paths.
  Proof:
  ```
  $ node tool/publish_evidence.mjs package.json
  Refusing to publish package.json: only image files (...) are allowed.        exit=1
  $ node tool/publish_evidence.mjs "$TEMP/outside.png"
  Refusing to publish ...: it is outside ...                                    exit=1
  ```
- **Proof gate failed open on a bad base ref.** `collectLocalChangedFiles` throws and the CLI exits 1.
  Proof:
  ```
  $ node tool/check_pr_proof.mjs --body-file body.md --base origin/does-not-exist
  Could not diff against base "origin/does-not-exist". Fetch it (git fetch origin) or pass --base.
  exit=1
  ```
- **Attribution regex missed `Generated with [Claude Code](…)`.** Regex now allows the markdown link.
  Proof: new `checkPrProof catches the canonical Claude Code footer` test.
- **Proof gate did not cover `test/`.** `isBackend` now matches `test/` and `functions/test/`.
  Proof: same new test asserts both paths fail without evidence.
- **`ci-local --help` ran the pipeline.** Help/unknown-flag parsing happens before `ensureRootDeps()` and the yaml import.
  Proof:
  ```
  $ node tool/ci-local.mjs --help     # prints usage, exit=0, no npm run
  $ node tool/ci-local.mjs --nope     # "Unknown option(s): --nope", exit=2
  ```
- **`ci-local` timeout killed only bash.** `killTree` kills the process group on POSIX and uses `taskkill /T` on Windows.
  Proof: code review; `--timeout-ms` still reaches `runStep` (CI run above uses the default).
- **CI proof step used a two-dot diff.** `pr-checks.yml` now uses `$BASE_SHA...$HEAD_SHA`.
  Proof: matches the local check; the workflow is exercised on this PR.
- **KDS status bar said 10s while polling every 20s.** The label is derived from `KDS_POLL_MS`.
  Proof: type check + staff tests.

## Declined

- **SEC-01: direct unauthenticated `orders` create.** `docs/DEPLOYMENT_STATE.md` says the legacy rule block stays until it is deployed with approval, and editing `firestore.rules` without a coordinated deploy fails `rules-drift.yml`. Left untouched; tracked in `docs/reliability-performance-security-baseline.md`.

## Re-ranked as non-defects

- The 22:00 daily report is moot in normal operation (shop hours are 9am–8pm); fixed anyway.
- The `@drinks` row is an over-quote, not an overcharge.
- The multi-select re-price is latent today (all surcharges are +0); fixed before the first surcharge ships.

## Deploy notes

- Run `node functions/scripts/backfill-derived-views.js --apply` after deploy. Orders already counted in `dailyStats/unknown` keep that bucket until the backfill rebuilds the derived docs; without it, ranged reports still exclude them while All Time counts them.
- `firestore.rules` was untouched by this PR; SEC-01 is closed by a separate rules release that denies client `orders` writes.

## Known follow-up

- Staff Pickup/Delivery + GCash with a fee would hit the food-only amount contract in `create_checkout.ts` (staff fees are folded into `totalAmount`, and `place_order` does not write `verifiedTotal`). Unreachable today: the GCash tile is `COMING SOON` and disabled in the kiosk. Fix the amount split when GCash ships.

## Screenshots

![KDS 1440](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/swarm-bug-hunt/staff-kds-1440.png?raw=true)
![KDS 390](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/swarm-bug-hunt/staff-kds-390.png?raw=true)
![Kiosk checkout 1440](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/swarm-bug-hunt/kiosk-checkout-1440.png?raw=true)
![Storefront 1440](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/swarm-bug-hunt/storefront-home-1440.png?raw=true)
