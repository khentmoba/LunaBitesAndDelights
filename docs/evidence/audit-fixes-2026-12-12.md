# Audit fixes — 2026-12-12 (scheduled audit round)

Fixes for the read-only audit's findings P1-1, P1-2, P3-1…P3-4 and the
menu-sheet hardening, applied on top of `origin/main` (`1fac4a8`, PR #203).
No P0 was found; server-authoritative pricing and the PR #201/#202 fixes were
re-verified, not re-reported.

## Fixes

- **P1-1 (bug, navigation)** — PayMongo success/cancel pages were dead ends:
  payment opens in a new tab, and if the browser discarded the kiosk tab
  during GCash authorization there was no way back to the receipt. Both pages
  now render a guarded **View your order receipt** / **Return to your order**
  button (via the shared `NoticeCard` layout) that is revealed only when a
  valid durable `luna.pending` handoff exists on the device, and points at
  `/kiosk/gcash/` — which already re-runs `createCheckoutSession` and lands
  on the receipt when PAID. The layout carries an explicit
  `[data-resume][hidden]{display:none}` rule: `.btn` sets
  `display:inline-flex`, which would otherwise defeat the `hidden`
  attribute (caught by screenshot proof at every viewport). Money was never
  at risk (the webhook settles); this removes the duplicate-order/support
  risk of a paid order that looks vanished.
- **P1-2 (reliability)** — the merge workflow's `check:prod-config --strict`
  gate was warn-only (`continue-on-error: true`) behind a justification dated
  2026-12-10 that is now stale: all 4 composite indexes + 8 TTL overrides are
  live and `check:prod-config` health is **ok** (re-verified live in this
  round, exit 0; the unprovisioned `STAFF_PIN_PEPPER` is a non-failing note).
  `continue-on-error` is removed so a missing/rotated secret, rules drift, or
  index regression blocks Hosting instead of shipping green, and the
  duplicated `getPaymentExceptions` smoke probe is deduped.
- **P3-1 (performance/reliability)** — the staff service worker
  (`luna-staff-v5` → `luna-staff-v6`) never pruned cached fonts/logos, so
  they could grow to the browser quota and evict the whole offline shell on
  a long-lived kitchen tablet. `cacheAndPrune` now prunes that branch at 40
  entries (mirroring `kiosk-sw.js`), via a shared `isFontAssetPath`
  predicate.
- **P3-2 (reliability)** — App Check activation failure only
  `console.warn`ed, so a broken site key silently degraded bot protection
  with no ops signal. The failure is now also persisted to the bounded
  runtime-error trail (`recordRuntimeError`, new exports in
  `runtime-errors.ts`) that the staff sign-in gate already surfaces. Still
  fail-open for shoppers; enforcement itself remains owner-gated off.
- **P3-3 (reliability/privacy)** — an abandoned (never submitted) checkout
  draft in sessionStorage pre-filled the next walk-in shopper on the shared
  tablet. The splash now blanks the shopper-facing fields of `DRAFT`
  alongside `RECEIPT` under the same prerender guard
  (`blankDraftForNextShopper` in `handoff.ts`); the GCash `PENDING` handoff
  deliberately survives. Review D1 refined this: the submitted-state anchors
  (`pendingDocId`/`pendingCart`/`idempotencyKey`) are preserved, because the
  cart survives the splash and wiping the key a lost-ack Cash retry needs
  would mint a second live order — the same full-teardown posture
  `resetKiosk`/`leaveScreen` already take when they clear cart too.
- **P3-4 (reliability)** — `getOrderStatus` charged its pre-auth probe
  limiter against one shared `'unknown'` bucket whenever the client IP
  could not be derived, so a forged flood from any no-IP source could 429
  legitimate receipt polls shop-wide. No-IP probes now key on the docId
  (`probeRateKeyFor`); the per-IP ceiling and the per-order post-auth limiter
  are unchanged.
- **Hardening** — the kiosk menu item sheet called `sheet.showModal()`
  unguarded. The double-tap guard makes it nearly unreachable, but it now
  mirrors `fee-sheet.ts` (try/catch, resolve silently) so a future second
  modal path cannot strand the tap.

(badges / styling of the payment pages: unchanged incumbent Pink Order Pad
card; only the guarded button and its CSS rule were added.)

## Proof

- `npm run ci -- --job=site` — all 6 executed steps pass (Astro check, lint,
  build, storefront tests incl. the new `audit-fixes-2026-12-12` guards).
- `npm run ci` (full) — functions build/lint/unit, rules emulator, and the
  emulator E2E order/staff/fees/nav all pass. Two lanes flaked during the
  full run (`Derived views`, cold-start emulator: `Function u… is not valid
  JSON` / 404-vs-403) and passed on isolated re-runs, including a clean
  `origin/main` baseline run of `test:derived` (8/8) — not caused by this
  change.
- `npm --prefix functions run check:prod-config -- --strict` — exit 0,
  `health.ok: true` against production (only the owner-gated PIN-pepper
  note). This is the exact gate P1-2 hardens.
- New tests: P3-4 probe keying + fake-limiter charge in
  `functions/test/order_status.test.js`; P1-1/P1-2/P3-1/P3-2/P3-3/sheet
  structural guards in `test/site/audit-fixes-2026-12-12.test.mjs`; updated
  pins in `test/site/app.test.mjs` (notice link list + hidden rule) and
  `test/site/staff.test.mjs` (SW predicate + asset cap + cache v6 fixture).
- Screenshots (`docs/evidence/payment-notice/`, headless Chrome against the
  emulator build, 320/390/768/1440px): success and cancel pages with a
  seeded durable handoff show the resume button first; without one the
  button is absent (computed `display:none` verified). A pixel diff
  confirms the two 390px renders differ only by that button.
- Impeccable detector over the changed files: no new findings in the changed
  lines (3 pre-existing warnings on untouched lines elsewhere).

## Owner-gated (unchanged, not in this PR)

- `STAFF_PIN_PEPPER` provisioning + binding (DEPLOYMENT_STATE §8 step 4),
  App Check enforcement (token metrics), the durable revocation rules
  deploy, and the payment-exception status backfill remain as documented.
