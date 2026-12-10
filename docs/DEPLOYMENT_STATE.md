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
| `STAFF_PIN_PEPPER` | Declared (`staffPinPepper` in `functions/src/secrets.ts`); **not bound** on `verifyStaff`/`updateStaffPin` yet | **No** | Declared in code (2026-12-10 audit fix) but deliberately unbound: firebase-tools validates every bound secret at deploy time (`validateSecretVersions` throws on a 404), and the hosting-merge workflow auto-deploys functions on merge — binding before provisioning would fail that deploy. Correct order: provision via `firebase functions:secrets:set STAFF_PIN_PEPPER`, *then* add `secrets: [staffPinPepper]` to both callables and deploy; logins then backfill peppered `staff_pin_index` doc IDs and delete legacy unsalted ones. Until then the env read is empty and the legacy SHA-256 index remains. |

## 2. Build-Time Public Keys (`.github/workflows/firebase-hosting-*.yml`)

- `PUBLIC_RECAPTCHA_SITE_KEY` (from GitHub secret `RECAPTCHA_SITE_KEY`) — Initializes Firebase App Check (reCAPTCHA Enterprise) in `app/src/kiosk/firebase.ts`.
- `PUBLIC_GOOGLE_MAPS_KEY` (from GitHub secret `GOOGLE_MAPS_BROWSER_KEY`) — Browser key for the Google Maps JavaScript API on `/kiosk/map/`; falls back to the tile-free picker when unset. It needs HTTP-referrer restrictions for `lunabitesanddelights.web.app/*`, `lunabitesanddelights.firebaseapp.com/*`, and `localhost/*`, and the Maps JavaScript API enabled on a billing account. `MAPTILER_KEY` / `PUBLIC_MAPTILER_KEY` is retired for the kiosk: that key's referrer allowlist only covered `lunaexpress.web.app`, so the canonical site got MapTiler's "Invalid key" watermark tiles until this switch.

## 3. Firebase App Check Enforcement

- **Client:** Active in production builds (`app/src/kiosk/firebase.ts` registers `ReCaptchaEnterpriseProvider` with `isTokenAutoRefreshEnabled: true`).
- **Cloud Functions (`enforceAppCheck`):** Intentionally **OFF** on public callables (`placeOrder`, `createCheckoutSession`, `verifyCheckoutPayment`, `sendOrderNotification`, `verifyStaff`) until App Check token metrics in Firebase Console confirm zero legitimate client drops. Do not enable `enforceAppCheck: true` in code-only PRs without explicit user instruction.

## 4. Firestore Rules & Indexes (`firestore.rules`, `firestore.indexes.json`)

- **Rules & index drift gate:** `.github/workflows/rules-drift.yml` runs on every push to `main` and daily at `03:17 UTC`, comparing `firestore.rules` (`check:rules-drift`) and `firestore.indexes.json` (`check:indexes-drift`) in git against live production (`lunaexpress`).
- **Live state:** production serves ruleset `3f7fa2fe` (verified 2026-12-10 via `check:rules-drift`): repo `firestore.rules` matches prod, and `pasugo_*`/`riders` already default to deny in the repo rules. Supersedes the `4e15df51` release note (2026-12-07, `2807f31`); the earlier `cb57074d` ruleset (2026-12-05) still allowed client order creation and was replaced when SEC-01 closed. The three orphan `pasugo_*` composite indexes are still live in prod (drift check, 2026-12-10) — SEC-02 index deletion remains pending with the next indexes deploy.
- **Deploy policy:** `.github/workflows/firebase-hosting-merge.yml` deploys Hosting and Cloud Functions automatically on merge to `main`, but does **not** auto-deploy `firestore.rules` or `firestore.indexes.json`.
- **Consequence for PRs:**
  - Any edit to `firestore.rules` merged to `main` without a coordinated `firebase deploy --only firestore:rules` will cause `.github/workflows/rules-drift.yml` to fail.
  - Composite index rollouts in `firestore.indexes.json` are tracked as production-gated items (`REL-01`, `R-03`, `PERF-01` in `docs/reliability-performance-security-baseline.md`). SEC-01 is resolved: `orders/{orderId}` is server-only. Do not modify `firestore.rules` in routine code PRs unless the task explicitly targets rules and coordinates deployment.
  - The `pasugo_*` and `riders` collections are empty in production and the feature was removed from this repo (`56daf4c`). Repo rules already default them to deny (matching prod ruleset `3f7fa2fe`, §4 above); only the three orphaned composite indexes still live in prod (§8 SEC-02).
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

- **SEC-02 — legacy `pasugo_*`/`riders` rules:** repo rules already default these collections to deny and match prod ruleset `3f7fa2fe` (verified 2026-12-10); what remains is deleting the three orphaned `pasugo_*` composite indexes still live in prod, in the next `firebase deploy --only firestore:indexes`, then re-run `check:indexes-drift`. Collections are empty in prod, so cost ≈ 0 until then.
- **SEC-04 — App Check enforcement:** stays OFF (§3) until Console token metrics confirm zero legitimate drops; then add `enforceAppCheck: true` to the five public callables and verify with `npm run e2e:order`.
- **Staff PIN pepper:** `staffPinPepper` is declared in `secrets.ts` but deliberately **not bound** yet (deploy-time secret validation would fail the auto-deploy on an unprovisioned secret — see §1). Sequence: provision `STAFF_PIN_PEPPER` (§1) → add `secrets: [staffPinPepper]` to `verifyStaff`/`updateStaffPin` → deploy functions. `pinIndexDocId(pin, pepper)` is already HMAC-ready with legacy fallback + backfill.
- **KDS active-status query (REL-01):** the live board still queries the newest 200 docs over 7 days; the client now preserves server-polled active orders when that limit truncates. The durable fix is a composite index on `(kds_orders: status, ts)` plus an active-status live query. The index is now declared in `firestore.indexes.json` (2026-12-10); deploy indexes first, then switch the query.
- **GCash enable/retire decision:** the UI tile is disabled ("coming soon") and `PRODUCT.md` now says so. The amount split is fixed server- and client-side (persisted total includes fees; the PayMongo amount sent by the kiosk is food-only). Enabling still needs a PayMongo-sandbox checkout E2E to receipt; retiring means deleting the dormant pipeline. Pick one deliberately.
- **Menu-config cache window:** server TTL is 5s per warm instance (`MENU_CONFIG_CACHE_TTL_MS`), so a staff price/stock change can still price stale on another instance for at most ~5s; the client cache is 60s and checkout already refreshes on price errors.
- **`paymentExceptions` TTL (REL-02):** `recordPaymentException` writes `expireAt` (180 days from last sighting) and the matching `fieldOverrides` entry **is in the repo** (`firestore.indexes.json`). It still needs the coordinated `firebase deploy --only firestore:indexes` before TTL deletion engages — confirm the TTL override is live with `npm --prefix functions run check:indexes-drift` (read-only; it asserts composites **and** TTL overrides, fail-closed) or `check:prod-config` — then confirm no open exception queue is being read manually from the Console before relying on expiry.
- **Payment-exception queue (operational runbook):** the staff **Payments** screen (`/staff/payments/`, backed by the staff-only `getPaymentExceptions` callable) lists OPEN exceptions — verified PayMongo payments that could not attach to an order (amount/session mismatch, duplicate payment). Until that screen is live in production, review them in the Firebase Console: Firestore → `paymentExceptions` collection, filter `status == OPEN`, newest `lastSeenAt` first. Resolve by matching the `paymentId`/`sessionId`/`referenceNumber` to the customer payment, then set `status` to `RESOLVED` (keep `expireAt` so TTL still cleans up). Check this queue whenever a customer reports a paid-but-unconfirmed GCash order, and before enabling the GCash UI tile (§8 GCash decision). The daily sales report now also surfaces the OPEN count in its Telegram message whenever it is above zero (R2, 2026-12-10 audit fix), so a growing backlog is visible without opening the Console; seed `config/menuPublic` (P3) and deploy the `(paymentExceptions: status, lastSeenAt)` index with the same indexes deploy (§8 PERF) to retire the count's fallback scan.
- **Unpaid-expiry oldest-first (R-03):** `expireStaleUnpaidOrders` drains by doc-ID order today; a `(orders: paymentStatus ASC, timestamp ASC)` composite index plus `orderBy('timestamp')` in `functions/src/orders/expire_unpaid.ts` would drain oldest-first. The index is now declared in `firestore.indexes.json` (2026-12-10); deploy indexes first, then switch the query; the `in` + `orderBy` form without the index fails every run with `FAILED_PRECONDITION`.
- **`paymentExceptions` list index (PERF):** `getPaymentExceptions` filters `status` + `orderBy('lastSeenAt')`; the `(paymentExceptions: status, lastSeenAt)` composite is now declared in `firestore.indexes.json` (2026-12-10). Until the indexes deploy lands, the callable falls back to a bounded 1,000-doc paged scan (warn-logged) on every Dashboard/Payments visit — deploy indexes to retire the fallback reads.
- **TTL overrides unconfirmed (REL-02/F7):** `firestore.indexes.json` declares TTL on `expireAt` for eight collections (including `customer_feedback`, resolved-notes retention). `check:indexes-drift` now asserts composites **and** TTL overrides (fail-closed), and on 2026-12-10 it reports all three new composites and all eight TTLs missing in production — the coordinated `firebase deploy --only firestore:indexes` (H1) is still pending; those collections grow unbounded until it lands. The merge workflow's `check:prod-config --strict` step is warn-only (`continue-on-error`) until H1 lands, then tightens to strict.
