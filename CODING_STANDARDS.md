# Coding Standards

Judgment calls not enforced by ESLint or `npm run ci`.

## Backend (`functions/src/`)

- **Lease & retry (`retry: true`):** On an active in-flight lease (`status === 'sending'` before TTL), throw/reject so Cloud Functions retries instead of dropping delivery. Isolate retry counters by trigger source (`attempts` vs. `reconcileAttempts`). After an external side effect succeeds (Telegram, PayMongo), persist completion state atomically; never leave a reclaimable `sending` lease.
- **Server-authoritative pricing:** Never trust client-supplied prices, totals, items, timestamps, or statuses in payment/notification handlers; read `orders/{id}` and re-price against `MENU_PRICES` / `VARIANT_PRICES`.
- **Unprovisioned secrets:** Never add a fail-closed gate on an unprovisioned secret unless `docs/DEPLOYMENT_STATE.md` confirms it is in Secret Manager or an API-verification fallback stays active.
- **Webhook HTTP statuses:** Map only `HttpsError('resource-exhausted')` to `429`; unexpected Firestore/internal webhook errors must return `500` so the caller retries.
- **Transactions:** Return the outcome from `db.runTransaction(...)` (or reset outer accumulators at the top of the callback) and derive responses/logs from the post-transaction result.
- **Caches:** Every module-level cache in Cloud Functions must define a bounded TTL or invalidation condition.
- **Operational messages:** Error messages and logs must only name scripts or runbooks that exist in `package.json`, `tool/`, or `functions/scripts/`.

## Frontend (`app/src/`, `app/public/`)

- **Async & lifecycle:** Guard overlapping async fetches with a monotonic `fetchSeq` and check `disposed` after every `await`. Clean up `onSnapshot` listeners and timers on teardown and unrecoverable auth errors (`permission-denied`, `unauthenticated`). Re-render only the changed subtree on incremental updates instead of calling `renderAll()`.
- **Runtime CSP & XSS:** When adding `fetch()` calls or third-party browser SDKs (e.g., Google Maps, reCAPTCHA), verify runtime sub-resource origins (stylesheets, fonts, workers) against `firebase.json` CSP. Escape untrusted HTML strings via `esc()` (`app/src/staff/ui.ts`) or assign `textContent`.

## Tests (`functions/test/`, `test/site/`)

- **Behavior over regexes:** Regression tests must exercise compiled/exported functions or pure helpers rather than `assert.match()` over `.ts` source text; reserve source/HTML scanning for static structural invariants.
