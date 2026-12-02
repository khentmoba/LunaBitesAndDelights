# Evidence: Admin & Staff Login HTTP 500 Fix (`verifyStaff`)

## Root Cause (Before)

Production `verifyStaff` Cloud Function logs (`firebase functions:log --only verifyStaff -n 30`) showed every valid staff/admin login failing inside `createStaffToken` (`functions/src/auth/verify_staff.ts:132`):

```text
Unhandled error FirebaseAuthError: Permission 'iam.serviceAccounts.signBlob' denied on resource (or it may not exist).
    at async createStaffToken (/workspace/lib/auth/verify_staff.js:151:25)
    at async verifyPinLogin (/workspace/lib/auth/verify_staff.js:190:35)
errorInfo: { code: 'auth/insufficient-permission' }
```

Read-only inspection of `lunaexpress` confirmed:

- `gcloud functions describe verifyStaff --gen2 --region=us-central1 --project=lunaexpress`:
  `serviceConfig.serviceAccountEmail: 379163254734-compute@developer.gserviceaccount.com`
- `gcloud services list --enabled --project=lunaexpress`:
  `iamcredentials.googleapis.com` was already `ENABLED`.
- `gcloud iam service-accounts get-iam-policy 379163254734-compute@developer.gserviceaccount.com --project=lunaexpress` and `gcloud projects get-iam-policy lunaexpress`:
  `379163254734-compute@developer.gserviceaccount.com` did not hold `roles/iam.serviceAccountTokenCreator` (needed for `iam.serviceAccounts.signBlob`).

## Production IAM Remediation (User-Approved)

Granted `roles/iam.serviceAccountTokenCreator` to `379163254734-compute@developer.gserviceaccount.com` on itself (least privilege):

```bash
gcloud iam service-accounts add-iam-policy-binding \
  379163254734-compute@developer.gserviceaccount.com \
  --member="serviceAccount:379163254734-compute@developer.gserviceaccount.com" \
  --role="roles/iam.serviceAccountTokenCreator" \
  --project=lunaexpress
```

Verified live SA IAM policy:

```json
{
  "bindings": [
    {
      "members": [
        "serviceAccount:379163254734-compute@developer.gserviceaccount.com"
      ],
      "role": "roles/iam.serviceAccountTokenCreator"
    },
    {
      "members": [
        "serviceAccount:github-action-1185900154@lunaexpress.iam.gserviceaccount.com"
      ],
      "role": "roles/iam.serviceAccountUser"
    }
  ],
  "etag": "BwZhnu8xxZI=",
  "version": 1
}
```

## Live Verification (`npm --prefix functions run check:prod-config`)

```json
  "staffAuthSigning": {
    "function": "verifyStaff",
    "serviceAccountEmail": "379163254734-compute@developer.gserviceaccount.com",
    "hasTokenCreatorRole": true
  }
```

## CI Gate Notes

- `npm --prefix functions audit --omit=dev --audit-level=high` and `npm --prefix app audit --omit=dev --audit-level=high` initially failed on a newly published critical advisory for transitive `websocket-driver <= 0.8.0`. Running `npm audit fix` (semver-compatible lockfile updates only, bumping `websocket-driver` to `0.8.3`) resolved both so `npm run ci` passes cleanly.

