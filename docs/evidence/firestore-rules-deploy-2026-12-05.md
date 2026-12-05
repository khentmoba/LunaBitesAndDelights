# Firestore Rules Deploy — 2026-12-05

## Summary

`firestore.rules` in the repo was three hardening changes ahead of what production served, so `.github/workflows/rules-drift.yml` had been failing on `main` since `b2b3ada` (2026-11-22). Merging to `main` deploys Hosting and Functions but never rules, so the repo change never reached production.

Released the repo file as-is. No rules source changed in this task.

| | Ruleset | Updated |
| --- | --- | --- |
| Before | `projects/lunaexpress/rulesets/34dc0a48-3676-4d5a-b7be-8ae282fc51f8` | 2026-11-15T00:27:41Z |
| After | `projects/lunaexpress/rulesets/cb57074d-64cc-4773-91ba-1ba3342fb71f` | 2026-12-05T07:07:46Z |

## What production was missing

All three came from `b2b3ada` and were never released:

1. `orders/{orderId}` client create: `totalAmount <= 50000`, `type` in `['Pickup','Delivery']`, `paymentMethod` in `['Cash','GCash']`, and a `YYYY-MM-DD` `dateLabel`. Without them an unauthenticated client create could name any type, method, date, and any amount up to ₱1,000,000.
2. `pasugo_errands` `available → cancelled` required only `customerPhone == customerPhone`, which `affectedKeys().hasOnly(['status'])` makes vacuous — any caller could cancel any errand. Now an approved rider or staff only.
3. `pasugo_sessions/{id}/messages` create dropped the "sender is this session's rider or staff" check, so any signed-in user could post into any session. Restored.

The `pasugo_errands`, `pasugo_sessions` and `riders` collections are empty in production and the feature was removed from this repo in `56daf4c`, so nothing live depends on the looser rules.

## Verification

Deploy (`npx firebase-tools deploy --only firestore:rules --project lunaexpress`):

```
i  cloud.firestore: checking firestore.rules for compilation errors...
+  cloud.firestore: rules file firestore.rules compiled successfully
i  firestore: uploading rules firestore.rules...
+  firestore: released rules firestore.rules to cloud.firestore
+  Deploy complete!
```

Drift gate now passes:

```
$ npm --prefix functions run check:rules-drift
OK: firestore.rules matches production projects/lunaexpress/rulesets/cb57074d-64cc-4773-91ba-1ba3342fb71f (updated 2026-12-05T07:07:46.648010Z).

$ npm --prefix functions run check:indexes-drift
OK: all 1 composite index(es) in firestore.indexes.json are READY in production.
Note: 3 additional live composite index(es) exist in production: pasugo_sessions|COLLECTION|riderId:ASCENDING,status:ASCENDING; pasugo_errands|COLLECTION|status:ASCENDING,createdAt:DESCENDING; pasugo_errands|COLLECTION|customerPhone:ASCENDING,createdAt:DESCENDING
```

Behavioural probe against production, unauthenticated client create of `orders` with `totalAmount: 60000` — the exact payload the previous ruleset accepted:

```
HTTP 403
{"error":{"code":403,"message":"Missing or insufficient permissions.","status":"PERMISSION_DENIED"}}
```

Nothing was written: the request was denied. Under the old ruleset this create passed the `totalAmount <= 1000000` check and would have been stored, so the denial confirms the new ruleset is the one being served.

The same file passes the emulator rules suite (`functions/test/emulator/firestore-rules.test.js`) in `npm run ci`.
