# SEC-01 — deny direct client writes to `orders/{orderId}`

## Problem

`firestore.rules` still allowed an unauthenticated client to `create` an order
document, with client-chosen `totalAmount`, `items`, `dateLabel` and payment
fields. `onOrderWritten` fires on every order write, so a forged document
bypassed `placeOrder` pricing and rate limits, injected fake Cash tickets into
`kds_orders`, polluted `dailyStats`, and sent kitchen Telegram alerts.

The kiosk's direct-write fallback was removed in SEC-11, so no production client
used that rule; it was pure attack surface.

## Change

`firestore.rules`:

```
match /orders/{orderId} {
  allow read, write: if false;
}
```

`placeOrder` is the only writer and runs through the Admin SDK, which bypasses
security rules. No client reads or writes orders.

## Tests

`functions/test/emulator/firestore-rules.test.js` now asserts the inverse of the
old contract: anonymous, staff and admin clients all fail to create, read,
update or delete an order, and the four historical checkout payloads
(`kiosk-cash`, `kiosk-gcash`, `staff-cash`, `staff-gcash`) are rejected as
client writes.

```
$ npm --prefix functions run test:rules
ℹ tests 12
ℹ pass 12
ℹ fail 0
```

`npm run ci` — all 12 executed steps pass, including the rules emulator suite.

## Deploy

Rules are released with `firebase deploy --only firestore:rules --project
lunaexpress`. Verify with `npm --prefix functions run check:rules-drift`; the
live ruleset id and release time are recorded in `docs/DEPLOYMENT_STATE.md`.

## Rollback

Firestore keeps every ruleset release. Re-deploy the previous ruleset (or the
previous `firestore.rules`) if a client turns out to depend on direct order
creation. No data migration is involved.
