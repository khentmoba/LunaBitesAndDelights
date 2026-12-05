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

## 2. Build-Time Public Keys (`.github/workflows/firebase-hosting-*.yml`)

- `PUBLIC_RECAPTCHA_SITE_KEY` (from GitHub secret `RECAPTCHA_SITE_KEY`) — Initializes Firebase App Check (reCAPTCHA Enterprise) in `app/src/kiosk/firebase.ts`.
- `PUBLIC_GOOGLE_MAPS_KEY` (from GitHub secret `GOOGLE_MAPS_BROWSER_KEY`) — Browser key for the Google Maps JavaScript API on `/kiosk/map/`; falls back to the tile-free picker when unset. It needs HTTP-referrer restrictions for `lunabitesanddelights.web.app/*`, `lunabitesanddelights.firebaseapp.com/*`, and `localhost/*`, and the Maps JavaScript API enabled on a billing account. `MAPTILER_KEY` / `PUBLIC_MAPTILER_KEY` is retired for the kiosk: that key's referrer allowlist only covered `lunaexpress.web.app`, so the canonical site got MapTiler's "Invalid key" watermark tiles until this switch.

## 3. Firebase App Check Enforcement

- **Client:** Active in production builds (`app/src/kiosk/firebase.ts` registers `ReCaptchaEnterpriseProvider` with `isTokenAutoRefreshEnabled: true`).
- **Cloud Functions (`enforceAppCheck`):** Intentionally **OFF** on public callables (`placeOrder`, `createCheckoutSession`, `verifyCheckoutPayment`, `sendOrderNotification`, `verifyStaff`) until App Check token metrics in Firebase Console confirm zero legitimate client drops. Do not enable `enforceAppCheck: true` in code-only PRs without explicit user instruction.

## 4. Firestore Rules & Indexes (`firestore.rules`, `firestore.indexes.json`)

- **Rules & index drift gate:** `.github/workflows/rules-drift.yml` runs on every push to `main` and daily at `03:17 UTC`, comparing `firestore.rules` (`check:rules-drift`) and `firestore.indexes.json` (`check:indexes-drift`) in git against live production (`lunaexpress`).
- **Live state:** production serves ruleset `cb57074d-64cc-4773-91ba-1ba3342fb71f`, released `2026-12-05T07:07:46Z` from `firestore.rules` at `8f67e45`. Repo and production matched as of that release; the previous ruleset (`34dc0a48-3676-4d5a-b7be-8ae282fc51f8`, `2026-11-15`) was three hardening changes behind (the `orders` client-create amount/type/payment/date guards, and the `pasugo_errands` / `pasugo_sessions` tightening from `b2b3ada`).
- **Deploy policy:** `.github/workflows/firebase-hosting-merge.yml` deploys Hosting and Cloud Functions automatically on merge to `main`, but does **not** auto-deploy `firestore.rules` or `firestore.indexes.json`.
- **Consequence for PRs:**
  - Any edit to `firestore.rules` merged to `main` without a coordinated `firebase deploy --only firestore:rules` will cause `.github/workflows/rules-drift.yml` to fail.
  - Legacy rule blocks in `firestore.rules` (direct client `create` on `orders/{orderId}`, `pasugo_errands`, `pasugo_sessions`, `riders`) and composite index rollouts in `firestore.indexes.json` are tracked as production-gated items (`SEC-01`, `SEC-02`, `REL-01`, `PERF-01` in `docs/reliability-performance-security-baseline.md`). Do not modify `firestore.rules` in routine code PRs unless the task explicitly targets rules and coordinates deployment.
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
