# Audit fixes — round 24 (2026-12-14): end-to-end validation evidence

Source: same-model audit subagent (Muse Ember 1.1, `variant: max`) on
2026-12-14. Scope fixed here: all 7 actionable findings (#1–#7). Findings #8
(staff stylesheet bundle) and #9 (accepted trade-offs) are documented
no-action items, noted at the end.

## Changes validated

1. **Visible keyboard focus** (`app/src/kiosk/tokens.css`, `kds.css`,
   `menu-manager.css`): global `:focus-visible` rule
   (`2px solid var(--plate)` — the `--plate` token is `#D91566`) in the
   shared token sheet, which every kiosk and staff page imports; the KDS
   menu item's `outline: 0` on `:focus-visible` now shows the plate outline;
   the menu-manager price box gains the same `box-shadow` ring its sibling
   fields already use. Two audit-cited shells already had `:focus-within`
   rings (staff login, KDS search) and are unchanged.
2. **Kiosk boot watchdog** (`app/public/kiosk/boot-watchdog.js`,
   `app/src/kiosk/boot.ts`, `firebase.json`): a classic script in `<head>`
   (CSP `script-src 'self'` forbids the audit's suggested inline attempt)
   arms an 8s timer; if the page has not signalled readiness by then, a
   tappable "This page didn't load — Reload" banner appears and the failure
   is recorded on the bounded `luna.lastRuntimeError` trail the staff
   sign-in gate already surfaces. Readiness is signalled by `kiosk/boot.ts`,
   imported first by every page module — not by the shared layout chunk
   (review round 2, D5: Astro builds layout and page as separate chunks, so
   a page-chunk-only failure must still trip the watchdog) — and the
   watchdog itself captures `/_astro/` script resource errors in the
   capture phase as a second signal (resource errors never reach the
   tripwire's bubble-phase listener). The watchdog path joins the
   `no-cache` header block in `firebase.json` alongside the other unhashed
   kiosk scripts. No service-worker CACHE bump is needed:
   `/kiosk/boot-watchdog.js` is neither a navigation nor a static asset for
   the kiosk worker (verified in `kiosk-sw.js`), so it is always
   network-fetched.
3. **Geocode failures** (`app/src/kiosk/geo.ts`,
   `app/src/pages/kiosk/map.astro`): `reverseGeocode`/`searchAddress` now
   return discriminated results (`ok` / `no-results` / `unavailable`)
   instead of conflating failure with emptiness. A failed reverse geocode
   no longer writes raw `"lat, lng"` coordinates as the order's address
   text — coordinates stay in `resolvedLat/Lng`, the card shows a
   "lookup unavailable / no street found" hint, and Confirm stays disabled
   until a real `display_name` resolves; `fetchAddress` returns `false` on
   failure so `confirm()` bails rather than saving an empty address with
   `pinned: true` (review round 1, D2). Search failures render a
   "Search unavailable — drag the pin instead" row instead of an empty
   list.
4. **KDS render churn + focus loss** (`app/src/staff/kds.ts`): tab badges
   keep a per-index `lastBadgeHtml` cache (unchanged counts no longer
   rewrite `innerHTML` on every tick/publish), cleared alongside
   `lastHtml.clear()` on both rebuild branches so fresh `[data-tabcount]`
   spans are always written (review round 1, D3); wide↔tabs rebuilds
   capture the focused card control by `data-card-id` + control selector
   and restore it after the rebuild — dataset lookup, not `CSS.escape`, so
   the jsdom test realm without a `CSS` global cannot throw, and
   `[data-check]` restores by its captured value (review round 1, D4),
   since item buttons are multi-instance per card.
5. **GCash lease contention** (`app/src/pages/kiosk/gcash.astro`,
   `app/src/kiosk/payment-host.ts`): an `aborted` error from
   `createCheckoutSession` retries once after 2s (then takes the server's
   fast reuse path) instead of landing on "Payment Error"; a second
   contention falls through to the existing error state with manual RETRY.
   The retry lives in `startCheckoutWithLeaseRetry` (`payment-host.ts`) —
   review round 1, D1, found the first cut recursed into `start()` while
   `starting` was still true, so the guard swallowed it and the budget was
   spent for nothing; the extracted loop has no re-entrancy hole and is
   covered behaviorally below.
6. **`$()` diagnosability** (`app/src/kiosk/dom.ts`): throws
   `missing element: <selector>` when a lookup matches nothing, instead of
   deferring a far-away TypeError. One line's worth of change, same
   non-null return type.
7. **GCash amount formatting** (`app/src/pages/kiosk/gcash.astro`): both
   money strings now go through `peso()` (₱1,234), matching every other
   amount in the app.

## Proof (run on `t3/fix-bugs-performance-reliability-24`)

- `astro check` — 0 errors (6 pre-existing hints on the untouched
  storefront overrides).
- `astro build` — 20 pages built; `build/app/kiosk/boot-watchdog.js`
  present (3,459 bytes); pages reference the watchdog.
- `node --test "test/site/*.test.mjs"` — **353 pass, 0 fail** (includes the
  KDS ALERT test that initially hung on the `CSS.escape`/`HTMLElement`
  realm issue during development; fixed and re-verified at 157ms).
- `npm run ci -- --job=site` — the site lane's executed steps pass
  (functions/app builds, lints, site tests). The functions lane and the
  emulator E2E lanes are unchanged by this diff (no `functions/src/`
  edits).
- `node tool/audit-proof-round24.mjs` — behavioral proofs (all pass):
  `$()` throws with the selector; `reverseGeocode` maps HTTP 429 → 
  `unavailable`, empty answer → `no-results`, network throw →
  `unavailable`, real answer → `ok` with `display_name` (never raw
  coordinates) — discriminated by fresh coordinates per case so the cache
  cannot mask a wrong mapping; `searchAddress` 503 → `unavailable` vs
  empty → `ok`; watchdog shows the banner + trail entry after 8s without
  boot and stays silent when `__lunaKioskBooted` is set; a failed
  `/_astro/` script resource error shows the banner immediately while a
  non-`/_astro/` error is ignored (D5);
  `startCheckoutWithLeaseRetry` drives a first `aborted` rejection into
  exactly one retry that returns the session, a second `aborted` propagates
  (bounded), non-`aborted` errors pass through, `retriesLeft: 0` disables
  the retry; GCash source carries the `peso()` formatting at both money
  strings.
- `node tool/screenshot.mjs --serve build/app` — rendered proof at the
  supported 390px viewport: `docs/evidence/audit-round24/cart-390.png` and
  `checkout-390.png` (empty-cart state renders correctly; no spurious
  watchdog banner on a normally-booting page). Watchdog-banner and
  GCash-sheet states are covered by the jsdom proofs above instead,
  because they need a deliberately broken chunk / a live order handoff.
- `node tool/check-sw-cache-bump.mjs` with this diff's file list —
  `SW cache-bump check passed (no worker-served asset changes)`.
- `npm --prefix functions run build` — clean (no function code changed;
  included as a regression guard).

## Known residuals (not in this PR)

- **Finding #8 (no action):** every staff page ships all staff CSS
  (~77KB, ~13KB gzipped, hashed + immutable-cached). Deliberate: the
  one-document workspace means later screens' `<head>` never loads.
- **Finding #9 (no action):** the `getOrderStatus` in-memory probe gate,
  pre-backfill report scans failing loud, webhook counter pruning, and
  keyless staff POS `placeOrder` are documented, accepted trade-offs
  (see `docs/DEPLOYMENT_STATE.md`).
- **Finding #6 follow-up (optional):** dozens of `querySelector(...)!`
  force-unwraps in pages/staff still defer to downstream TypeErrors;
  `$()` now fails loudly at the lookup, but converting the remaining
  sites is a separate sweep.
