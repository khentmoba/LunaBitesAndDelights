# Audit fixes — 2026-12-14 round 27

Source: max-thinking subagent audit (same model as the parent thread) of
`app/`, `functions/`, `tool/`, tests, `firestore.rules`, indexes, and
`firebase.json` — 3 HIGH, 7 MEDIUM, 4 LOW. Every finding was re-verified
against source in this session before fixing. Three findings are
**owner-gated production actions** (already sequenced in
`docs/DEPLOYMENT_STATE.md` §1/§3/§8 with explicit "do not run from an agent
without explicit instruction"); they are documented here, not silently
shipped, because binding an unprovisioned secret breaks the merge deploy,
enabling App Check without Console metrics sign-off can drop legitimate
orders, and a rules deploy without coordination breaks the drift gate.

## Owner-gated (verified live this session, no code change here)

- **H1 (security)** — Staff PIN index is unsalted SHA-256 in prod.
  `functions/src/auth/verify_staff.ts` `pinIndexDocId` + `secrets.ts`:
  `STAFF_PIN_PEPPER` is declared but deliberately unbound, and prod
  `check:prod-config` confirms it is **not provisioned** in Secret Manager
  (health note: "legacy unsalted SHA-256, offline brute-force exposure").
  Sequence (DEPLOYMENT_STATE §1/§8 step 4): provision the secret → bind
  `secrets: [staffPinPepper]` on `verifyStaff`/`updateStaffPin` → deploy;
  logins then backfill peppered doc IDs and delete legacy ones (code paths
  already exist and are unchanged by this PR).
- **H2 (security/reliability)** — App Check never enforced; client activation
  fails open (`app/src/kiosk/firebase.ts:48-67`; zero `enforceAppCheck` in
  `functions/src/`). DEPLOYMENT_STATE §3: stays OFF until Console token
  metrics confirm zero legitimate drops, then add `enforceAppCheck: true`
  to the five public callables and re-run `e2e:order`. Owner sign-off on
  metrics cannot be taken from a code audit.
- **M1 (security)** — KDS reads survive session revocation until token
  expiry at the rules layer (`firestore.rules` `isStaff()` checks only
  `uid`+`role`; the 60s heartbeat tears down honest clients only). Durable
  fix is the coordinated deploy in DEPLOYMENT_STATE §8 (A5):
  server-written `staff_revocations/{uid}` gated in `isStaff()`. Editing
  `firestore.rules` in a routine PR would fail the rules-drift gate.

## Fixed in this PR

- **H3 (security)** — Legacy 4–5 digit PINs accepted indefinitely under a
  guessable global budget (20 fails/15 min ≈ 1,920 guesses/day against a
  10,000-space). `verify_staff.ts`: `legacyPinCutoffActive()` — when the
  owner sets `LUNA_LEGACY_PIN_CUTOFF=YYYY-MM-DD`, sub-6-digit PIN logins are
  rejected (generic failure, loud log). `verifyPinLogin` returns
  `isLegacyPin`; `app/src/staff/login.ts` prompts an immediate PIN change
  on legacy-length sign-in. Until the env date is set, behavior is
  unchanged (owner-timed migration, as documented).
- **L3 (bug)** — PIN scan-cache miss could false-reject a never-indexed
  account for up to the 30s TTL. `verify_staff.ts`: an empty candidate set
  now refetches `fetchAllStaffAccountDocs` once bypassing the cache (and
  refreshes the cache) before the dummy-verify failure.
- **M2 (reliability)** — Delivery pinning dead-ended on Nominatim 429/5xx.
  `app/src/kiosk/geo.ts` adds `reverseGeocodeGoogle()` (same discriminated
  shape, shares the reverse cache); `map.astro` creates a `google.maps.Geocoder`
  once Maps loads and falls back to it **only** on Nominatim `unavailable`
  (never overrides `no-results`, never fabricates an address from raw
  coordinates).
- **M3 (security)** — Durable GCash handoff (PII + status token) survived to
  the next shopper in `localStorage` for 2h. `app/src/pages/kiosk/index.astro`
  (splash) now clears `PENDING` at the same new-customer boundary as
  `RECEIPT`, under the same prerender guard. Checkout's sessionStorage draft
  anchors (`pendingDocId`/`idempotencyKey`) survive and dedupe a resubmit to
  the same order, which re-creates the handoff — no duplicate-order risk.
- **M4 (performance)** — ~900 KB full menu doc fetched to render a few
  custom-item photos. `menu-overrides.ts` adds `fetchCustomItemPhotos()`:
  Firestore REST field masks (`customItems.<id>.imageDataUrl`) fetch only
  the missing bytes; `menu.astro` and `staff/menu-manager.ts` try the
  masked read first and fall back to the full doc only when it yields
  nothing for ids the slim doc says have photos.
- **M5 (performance)** — Service-worker prune enumerated the whole cache on
  every asset write. Both workers (`kiosk-sw.js` v6, `staff/sw.js` v8 — bumps
  required by the repo's own CACHE discipline) keep approximate per-class
  counts in worker memory, seeded from one enumeration, and skip
  `cache.keys()` while under the cap; hard caps remain the backstop.
- **M6 (performance/reliability)** — Pre-backfill fallback scans could pay
  20,000 reads per report call whenever the `stats_meta/dailyStats` marker
  was missing/reset. `daily_stats.ts` adds a per-db circuit breaker
  (`fallbackScanCircuitOpen`/`tripFallbackScanCircuit`, 10 min, loud error
  log) tripped where the scan throws `failed-precondition`; `scanOrdersForDate`
  and the lifetime fallback short-circuit on it. Marker is live in prod, so
  this is regression insurance, mirroring the KDS missing-index breaker.
- **M7 (reliability/security)** — Underivable client IP collapsed all
  callers into shared `'unknown'` rate buckets. `feedback/notes.ts` scopes
  the no-IP bucket by a hashed idempotency key; `place_order.ts` by a
  hashed idempotency-key class; `create_checkout.ts`/`verify_payment.ts` by
  the order doc id (mirrors `order_status.probeRateKeyFor`). The webhook
  keeps `'unknown'` (PayMongo server calls). Per-IP behavior is unchanged.
- **L1 (performance)** — Dashboard rebuilt its entire DOM (and re-measured
  layout via `fitValues`/`diagonals`) on every render. `dashboard.ts` now
  patches only the payment-exceptions section in place when the rest of
  the signature is unchanged (mirrors the KDS per-section guards); full
  rebuilds still happen on any other change.
- **L2 (performance)** — Missing-index KDS fallback read ~2,001 docs per
  poll, then paid a second page, truncating silently. `kds.ts`: the
  unordered subset is now served newest-first on the same page with
  `truncated: true` — the banner/backoff engage, the freshest tickets stay
  visible, and the call costs one page. (Index is live in prod per
  `check:indexes-drift`; regression-only path.)
- **L4 (bug)** — Kiosk feedback success path never reset its sending flag.
  `app/src/kiosk/feedback.ts` resets `sending`/button on success exactly
  like the catch branch and the storefront twin, so a bfcache restore
  cannot wedge a disabled "SENDING..." button.

## Verification

- `functions`: `tsc` build clean; unit tests 409/409 pass (new/updated:
  M6 breaker, M7 bucket hashing, H3 cutoff + L3 bypass structural pins,
  L2 same-page serve contract).
- `app`: `astro check` 0 errors; build clean; site tests 367/367 pass
  (new/updated: M2 fallback behavior, M3 splash clear, M4 masked fetch,
  M5 counter pins + cache bumps, L1 node-identity patch, L4 success reset).
- Screenshots: splash 320/390/768/1440, map 390, menu 390/1440, login
  390/1440 — before/after pairs compared with `tool/png_diff.mjs`:
  **zero pixel differences** (behavior/perf/security changes only).

![splash-after-320.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-round27/splash-after-320.png?raw=true)
![splash-after-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-round27/splash-after-390.png?raw=true)
![splash-after-768.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-round27/splash-after-768.png?raw=true)
![splash-after-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-round27/splash-after-1440.png?raw=true)
![map-after-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-round27/map-after-390.png?raw=true)
![menu-after-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-round27/menu-after-390.png?raw=true)
![menu-after-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-round27/menu-after-1440.png?raw=true)
![login-after-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-round27/login-after-390.png?raw=true)
![login-after-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-round27/login-after-1440.png?raw=true)

- E2E (`npm run e2e`): all four suites pass against the emulators with real
  Chrome (order, staff, fees, nav; nav 65/65 checks). One earlier
  `npm run ci` lane failed `order` under full-lane load; the suite passes
  standalone (6.5s) and in the full lane on re-run — a load flake, not a
  regression. Note: two early standalone runs hit an emulator
  "Failed to find location of Firebase Functions SDK" error before the
  functions build was current; once built, the emulators load functions
  normally (see the passing runs above).
- Prod state (read-only): `check:prod-config` ok (STAFF_PIN_PEPPER absent —
  H1 above); `check:indexes-drift` ok (all composites + TTLs live).
