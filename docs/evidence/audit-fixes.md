# Audit-fixes evidence (M1–M3, L1–L3, L4, L7, L8)

Branch: `t3/fix-bugs-performance-reliability-5`
Base: `332351703433b92189a7f00cf961b87ab1db7426` (`origin/main` at branch time)

## What changed

- **M1 (bug):** a staff rename/delete of a custom menu item between an order's
  commit and the shopper's retry defeated idempotent dedupe and minted a
  duplicate live order. `validateAndPriceItems` now persists the
  server-resolved `menuItemId` on priced/stored items; `place_order.ts` adds
  id-keyed identity/cart fingerprints (name fallback for legacy orders) and a
  deleted-item subset match. The full-payload `idempotencyHash` stays
  name-keyed (byte-compatible with already-stored hashes). Follow-up review
  findings hardened this: only the server-resolved `customItem.id` is
  persisted, only `/^custom_[a-z0-9_]{4,40}$/` ids participate in id-keyed
  dedupe, and the client cart strips non-custom ids at the write choke point
  (keeps built-in lines; stable merge identity across reloads).
- **M2 (reliability/perf):** the stale-unpaid sweep persisted a rotating
  start cursor (`system_state/stale_unpaid_sweep_cursor`) so a >2,000-doc
  backlog's tail is covered across daily runs instead of starving. The
  string-cursor path uses `orderBy(FieldPath.documentId())` so the boundary
  binds correctly. The durable `(paymentStatus, timestamp)` index fix stays
  prod-gated.
- **M3 (perf):** a truncated-but-healthy KDS poll now backs off one interval
  step (20s→40s) instead of re-scanning up to ~2,000 docs every 20s/tablet
  forever; failures continue the same ladder.
- **L1 (bug):** the notification reconciler re-reads the order doc fresh at
  deliver time and skips terminal orders (missing doc → not sent), so an
  order completing/cancelling between scan and deliver is never
  re-announced.
- **L2 (bug):** terminal orders are never stale-unpaid — no more
  `Completed + PAYMENT_EXPIRED` combos.
- **L3/L4 (tooling):** parity static server returns 400 on malformed URL
  encoding instead of crashing; perf-probe path check gains a separator
  boundary.
- **L7 (bug/UX):** cart sync drops lines whose variant no longer resolves
  (reviewable cart-refresh) instead of keeping a stale price and falling
  through to the server's whole-cart reset.
- **L8 (docs):** `SECURITY.md` per-account budget corrected to 100 (code
  value); `DEPLOYMENT_STATE.md` TTL line updated to match repo state.

Deliberately declined: **L5** (dashboard fresh-orders/stale-stats paint) —
existing tests codify "healthy recent orders render despite analytics
failure" with the error banner shown and the cache write already gated on
both halves; the change is a clarifying comment only. **M4** (PIN pepper)
and **M5** (App Check) stay prod-gated per `DEPLOYMENT_STATE.md` §8.

## Evidence

- `npm run ci` (full local suite): **all 14 executed steps passed**, 10
  skipped (linux-only secret scan; PR-proof step needs PR context). Includes
  functions build, astro check (0 errors), lint, unit tests (306 pass),
  storefront tests (275 pass, incl. new M1/L2/M2/D6/D8 regression tests),
  Firestore rules tests (emulator), derived-views tests (emulator), and
  E2E order + staff + fees + nav flows (emulator, real Chrome).
- Review loop (max thinking, 4 rounds): R1 triage fixed D1–D3, ignored
  D4/D5; R2 fixed D6 (cart lines kept) + D7 (missing doc); R3 fixed D8
  (write-time normalize); R4 **SHIP**.
- Screenshots (evidence branch): kiosk menu at 390/768/1440, staff
  sign-in at 1440 (dashboard requires auth; dashboard paint behavior is
  covered by the site tests above).
