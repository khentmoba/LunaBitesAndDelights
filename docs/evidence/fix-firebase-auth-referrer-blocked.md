# Evidence: Firebase Auth Referrer Blocked & Uninitialized Auth Fix

## Root Cause (Before)

Client sign-in on `https://lunabitesanddelights.web.app/` (`signInWithCustomToken` in `app/src/staff/session.ts`) failed with:

```text
Firebase: Error (auth/requests-from-referer-https://lunabitesanddelights.web.app/-are-blocked.).
```

Read-only inspection of GCP project `lunaexpress` (`gcloud services api-keys list --project=lunaexpress`) confirmed the Firebase browser API key (`88a98efc-77e7-43f4-8202-39ba6381af35`, `AIzaSyBAtF167ua5zEH-xhP2U9dObFWlQz3lF-Y` in `app/src/kiosk/firebase.ts`) restricted HTTP referrers only to the legacy `lunaexpress` hostnames and localhost:

```json
"browserKeyRestrictions": {
  "allowedReferrers": [
    "lunaexpress.web.app/*",
    "lunaexpress.firebaseapp.com/*",
    "localhost/*",
    "127.0.0.1/*"
  ]
}
```

Reproducing the exact client call against `identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken` with `Referer: https://lunabitesanddelights.web.app/` returned:

```text
403 PERMISSION_DENIED
reason: API_KEY_HTTP_REFERRER_BLOCKED
message: "Requests from referer https://lunabitesanddelights.web.app/ are blocked."
```

## Production Remediation (User-Approved)

### 1. Allow canonical hosting referrers on the Firebase browser API key

Updated `88a98efc-77e7-43f4-8202-39ba6381af35` while preserving all 27 existing `apiTargets` and existing `allowedReferrers`:

```bash
gcloud services api-keys update \
  projects/379163254734/locations/global/keys/88a98efc-77e7-43f4-8202-39ba6381af35 \
  --project=lunaexpress \
  --no-check-existing-usage \
  --allowed-referrers="lunaexpress.web.app/*,lunaexpress.firebaseapp.com/*,localhost/*,127.0.0.1/*,lunabitesanddelights.web.app/*,lunabitesanddelights.firebaseapp.com/*,lunabitesanddelights--*.web.app/*"
```

Re-probing `identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken` confirmed `https://lunabitesanddelights.web.app/` and `https://lunabitesanddelights.firebaseapp.com/` passed the referrer check, which surfaced the next blocker:

```text
https://lunabitesanddelights.web.app/ 400 CONFIGURATION_NOT_FOUND
https://lunabitesanddelights.firebaseapp.com/ 400 CONFIGURATION_NOT_FOUND
```

`GET https://identitytoolkit.googleapis.com/admin/v2/projects/lunaexpress/config` returned `404 Not Found`, confirming Firebase Authentication had never been initialized on project `lunaexpress`.

### 2. Initialize Firebase Authentication on `lunaexpress`

Called `POST https://identitytoolkit.googleapis.com/v2/projects/lunaexpress/identityPlatform:initializeAuth` (`{}`), which created `projects/379163254734/config`.

## Live Verification (After)

Re-probing `identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken` with a dummy token now passes both API key referrer validation and Identity Platform config lookup, reaching custom-token format validation:

```text
https://lunabitesanddelights.web.app/ 400 INVALID_CUSTOM_TOKEN : Invalid assertion format. 3 dot separated segments required.
https://lunabitesanddelights.firebaseapp.com/ 400 INVALID_CUSTOM_TOKEN : Invalid assertion format. 3 dot separated segments required.
```

Live `npm --prefix functions run check:prod-config` output:

```json
  "firebaseAuth": {
    "initialized": true,
    "authorizedDomains": [
      "lunaexpress.firebaseapp.com",
      "lunaexpress.web.app"
    ]
  },
  "firebaseWebApiKey": {
    "uid": "88a98efc-77e7-43f4-8202-39ba6381af35",
    "displayName": "Browser key (auto created by Firebase)",
    "allowedReferrers": [
      "lunaexpress.web.app/*",
      "lunaexpress.firebaseapp.com/*",
      "localhost/*",
      "127.0.0.1/*",
      "lunabitesanddelights.web.app/*",
      "lunabitesanddelights.firebaseapp.com/*",
      "lunabitesanddelights--*.web.app/*"
    ],
    "missingRequiredReferrers": [],
    "allowsCanonicalHosts": true
  }
```
