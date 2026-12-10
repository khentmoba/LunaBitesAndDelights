# Production Deployment & Environment State

Read-only reference for production state that cannot be inspected from a local checkout without credentials. Update this file whenever secrets, App Check enforcement, or Firestore rules change in production (`lunaexpress`).

## 1. Secret Manager (`functions/src/secrets.ts`)

| Secret Name | Declared in `secrets.ts` | Provisioned in Prod | Notes |
| --- | --- | --- | --- |
| `TELEGRAM_TOKEN` | Yes (`telegramToken`) | Yes (v1) | Bot token for order, payment, and daily report alerts. |
| `TELEGRAM_CHAT_ID` | Yes (`telegramChatIds`) | Yes (v1, v2) | Comma-separated target chat IDs. |
| `PAYMONGO_SECRET_KEY` | Yes (`paymongoSecret`) | Yes (v1) | Used by `createCheckoutSession`, `verifyCheckoutPayment`, and `paymongoWebhook`. |
| `GOOGLE_MAPS_API_KEY` | Yes (`googleMapsApiKey`) | Yes (v1) | Optional static map preview fallback in `send_notification.ts`. |
| `PAYMONGO_WEBHOOK_SECRET` | Yes (`paymongoWebhookSecret`) | **Yes (v1)** | Provisioned in Secret Manager (v1 created `2026-07-06`) and bound to `paymongoWebhook`. HMAC verification is mandatory; the PayMongo API verification fallback (`fetchCheckoutSessionDetailed`) remains as a second check on session state and amount. |
| `STAFF_PIN_PEPPER` | Not yet (`functions/src/auth/verify_staff.ts` reads env `STAFF_PIN_PEPPER` when present) | **No** | Code-ready HMAC-peppered PIN index (see §8). Provision via `firebase functions:secrets:set STAFF_PIN_PEPPER`, then a small production-gated code change — `defineSecret('STAFF_PIN_PEPPER')` in `secrets.ts` bound via `secrets: [...]` on `verifyStaff`/`updateStaffPin` (Cloud Functions v2 only exposes declared secrets; the env read alone only applies in the emulator/local tools) — then deploy; logins backfill peppered `staff_pin_index` doc IDs and delete legacy unsalted ones. Until then the legacy SHA-256 index remains. |

## 2. Build-Time Public Keys (`.github/workflows/firebase-hosting-*.yml`)

- `PUBLIC_RECAPTCHA_SITE_KEY` (from GitHub secret `RECAPTCHA_SITE_KEY`) — Initializes Firebase App Check (reCAPTCHA Enterprise) in `app/src/kiosk/firebase.ts`.
- `PUBLIC_GOOGLE_MAPS_KEY` (from GitHub secret `GOOGLE_MAPS_BROWSER_KEY`) — Browser key for the Google Maps JavaScript API on `/kiosk/map/`; falls back to the tile-free picker when unset. It needs HTTP-referrer restrictions for `lunabitesanddelights.web.app/*`, `lunabitesanddelights.firebaseapp.com/*`, and `localhost/*`, and the Maps JavaScript API enabled on a billing account. `MAPTILER_KEY` / `PUBLIC_MAPTILER_KEY` is retired for the kiosk: that key's referrer allowlist only covered `lunaexpress.web.app`, so the canonical site got MapTiler's "Invalid key" watermark tiles until this switch.

## 3. Firebase App Check Enforcement

- **Client:** Active in production builds (`app/src/kiosk/firebase.ts` registers `ReCaptchaEnterpriseProvider` with `isTokenAutoRefreshEnabled: true`).
- **Cloud Functions (`enforceAppCheck`):** Intentionally **OFF** on public callables (`placeOrder`, `createCheckoutSession`, `verifyCheckoutPayment`, `sendOrderNotification`, `verifyStaff`) until App Check token metrics in Firebase Console confirm zero legitimate client drops. Do not enable `enforceAppCheck: true` in code-only PRs without explicit user instruction.

## 4. Firestore Rules & Indexes (`firestore.rules`, `firestore.indexes.json`)

- **Rules & index drift gate:** `.github/workflows/rules-drift.yml` runs on every push to `main` and daily at `03:17 UTC`, comparing `firestore.rules` (`check:rules-drift`) and `firestore.indexes.json` (`check:indexes-drift`) in git against live production (`lunaexpress`).
- **Live state:** production serves ruleset `4e15df51-3146-47b5-bf8b-9220bad3b0ca`, released `2026-12-07T08:42:04Z` from `firestore.rules` at `2807f31`. Repo and production matched as of that release; the previous ruleset (`cb57074d-64cc-4773-91ba-1ba3342fb71f`, `2026-12-05`) still allowed client order creation and was replaced when SEC-01 closed.
- **Deploy policy:** `.github/workflows/firebase-hosting-merge.yml` deploys Hosting and Cloud Functions automatically on merge to `main`, but does **not** auto-deploy `firestore.rules` or `firestore.indexes.json`.
- **Consequence for PRs:**
  - Any edit to `firestore.rules` merged to `main` without a coordinated `firebase deploy --only firestore:rules` will cause `.github/workflows/rules-drift.yml` to fail.
  - Legacy rule blocks in `firestore.rules` (`pasugo_errands`, `pasugo_sessions`, `riders`) and composite index rollouts in `firestore.indexes.json` are tracked as production-gated items (`SEC-02`, `REL-01`, `PERF-01` in `docs/reliability-performance-security-baseline.md`). SEC-01 is resolved: `orders/{orderId}` is server-only. Do not modify `firestore.rules` in routine code PRs unless the task explicitly targets rules and coordinates deployment.
  - The `pasugo_*` and `riders` collections are empty in production and the feature was removed from this repo (`56daf4c`); the rule blocks and three extra live composite indexes remain but no client uses them.
  - If `.github/workflows/rules-drift.yml` is already failing on `main` for a PR that did not touch `firestore.rules`, it reflects pre-existing production rules drift (not a regression from the PR); do not edit `firestore.rules` to silence it.

## 5. Cloud Functions v2 Custom-Token Signing IAM (`verifyStaff`)

- `verifyStaff` runs on Cloud Functions v2 under the default Compute Engine runtime service account (`379163254734-compute@developer.gserviceaccount.com`).
- Minting Firebase Auth custom tokens via `getAuth().createCustomToken(...)` uses IAM Credentials API (`iamcredentials.googleapis.com`, enabled) `iam.serviceAccounts.signBlob` on the runtime service account.
- **Required IAM binding:** `379163254734-compute@developer.gserviceaccount.com` must hold `roles/iam.serviceAccountTokenCreator` on itself (granted `2026-12-02` after `verifyStaff` returned HTTP 500 `auth/insufficient-permission` on valid logins). Without it, all admin and staff logins fail with HTTP 500.

## 6. Firebase Web API Key Referrers & Auth Initialization

- **Browser API key (`88a98efc-77e7-43f4-8202-39ba6381af35`, `AIzaSyBAtF167ua5zEH-xhP2U9dObFWlQz3lF-Y`):** `restrictions.browserKeyRestrictions.allowedReferrers` must include `lunabitesanddelights.web.app/*` and `lunabitesanddelights.firebaseapp.com/*` (added `2026-12-02` alongside the legacy `lunaexpress.*`, `localhost/*`, and `127.0.0.1/*` entries). Without them, client calls to `identitytoolkit.googleapis.com` (such as `signInWithCustomToken` on `/staff/`) fail with `403 API_KEY_HTTP_REFERRER_BLOCKED`.
- **Firebase Auth project config (`projects/379163254734/config`):** Initialized via `identityPlatform:initializeAuth` on `2026-12-02`. Without an initialized Identity Platform config, `signInWithCustomToken` returns `400 CONFIGURATION_NOT_FOUND`.

## 7. Local Read-Only Inspection (`check:prod-config`, `check:rules-drift`, `check:indexes-drift`)

- `npm --prefix functions run check:prod-config`, `npm --prefix functions run check:rules-drift`, and `npm --prefix functions run check:indexes-drift` automatically resolve an OAuth token from:
  1. `FIREBASE_RULES_ACCESS_TOKEN`
  2. The local Firebase CLI session (`~/.config/configstore/firebase-tools.json` via `firebase-tools/lib/auth`)
  3. `gcloud auth print-access-token`
  4. `GOOGLE_APPLICATION_CREDENTIALS` (Application Default Credentials)
- Run `npm --prefix functions run check:prod-config` to inspect live Secret Manager secret names (metadata only), live Firestore ruleset release status, composite indexes, `verifyStaff` custom-token signing IAM readiness, Firebase Auth initialization status, and Firebase browser API key referrer coverage without touching secret values or deploying anything.

## 8. Production-Gated Audit Follow-Ups (2026-12-08 audit)

These need explicit owner instruction plus a coordinated production deploy; none were done in a code-only PR:

- **SEC-02 — legacy `pasugo_*`/`riders` rules:** delete the rule blocks and the three orphaned composite indexes, then `firebase deploy --only firestore:rules,firestore:indexes` and re-run both drift checks. Collections are empty in prod, but the live rules still allow public list/create.
- **SEC-04 — App Check enforcement:** stays OFF (§3) until Console token metrics confirm zero legitimate drops; then add `enforceAppCheck: true` to the five public callables and verify with `npm run e2e:order`.
- **Staff PIN pepper:** provision `STAFF_PIN_PEPPER` (§1), land the small binding code change (`defineSecret` in `secrets.ts` plus `secrets: [...]` on `verifyStaff`/`updateStaffPin` — deploy-only binding cannot expose the env read), then deploy functions. `pinIndexDocId(pin, pepper)` is already HMAC-ready with legacy fallback + backfill.
- **KDS active-status query (REL-01):** the live board still queries the newest 200 docs over 7 days; the client now preserves server-polled active orders when that limit truncates. The durable fix is a composite index on `(status, ts)` plus an active-status live query — deploy the index first, then switch the query.
- **GCash enable/retire decision:** the UI tile is disabled ("coming soon") and `PRODUCT.md` now says so. The amount split is fixed server- and client-side (persisted total includes fees; the PayMongo amount sent by the kiosk is food-only). Enabling still needs a PayMongo-sandbox checkout E2E to receipt; retiring means deleting the dormant pipeline. Pick one deliberately.
- **Menu-config cache window:** server TTL is 5s per warm instance (`MENU_CONFIG_CACHE_TTL_MS`), so a staff price/stock change can still price stale on another instance for at most ~5s; the client cache is 60s and checkout already refreshes on price errors.
- **`paymentExceptions` TTL (REL-02):** `recordPaymentException` writes `expireAt` (180 days from last sighting) and the matching `fieldOverrides` entry **is in the repo** (`firestore.indexes.json`). It still needs the coordinated `firebase deploy --only firestore:indexes` before TTL deletion engages — verify with `npm --prefix functions run check:indexes-drift` (read-only) which side prod is on — then confirm no open exception queue is being read manually from the Console before relying on expiry.
- **Payment-exception queue (operational runbook):** the staff **Payments** screen (`/staff/payments/`, backed by the staff-only `getPaymentExceptions` callable) lists OPEN exceptions — verified PayMongo payments that could not attach to an order (amount/session mismatch, duplicate payment). Until that screen is live in production, review them in the Firebase Console: Firestore → `paymentExceptions` collection, filter `status == OPEN`, newest `lastSeenAt` first. Resolve by matching the `paymentId`/`sessionId`/`referenceNumber` to the customer payment, then set `status` to `RESOLVED` (keep `expireAt` so TTL still cleans up). Check this queue whenever a customer reports a paid-but-unconfirmed GCash order, and before enabling the GCash UI tile (§8 GCash decision).
- **Unpaid-expiry oldest-first (R-03):** `expireStaleUnpaidOrders` drains by doc-ID order today; a `(paymentStatus ASC, timestamp ASC)` composite index plus `orderBy('timestamp')` in `functions/src/orders/expire_unpaid.ts` would drain oldest-first. Deploy the index first via `firebase deploy --only firestore:indexes`, then switch the query; the `in` + `orderBy` form without the index fails every run with `FAILED_PRECONDITION`.
