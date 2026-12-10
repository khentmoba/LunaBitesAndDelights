# Audit fix validation — bugs, performance, reliability

Scope: fixes for a read-only audit's confirmed findings (2 medium, 4 low) plus
two verified suspected lows (S1 probe cap, S3 chip overlap). S2 (kiosk menu
server-renders all sections) was left alone — mitigated by lazy images and
`content-visibility`, measure before changing.

## Changes

| # | Severity | Category | Fix |
|---|---|---|---|
| 1 | Medium | bug | Storefront hero/closing/FAQ + JSON-LD `paymentAccepted` promised GCash while the server kill switch (`LUNA_GCASH_ENABLED`) refuses GCash orders and the checkout tile is disabled. Copy now cash-only ("cash pag-abot" / "Cash on delivery or pickup"); `PRODUCT.md` line aligned. |
| 2 | Medium | performance | Staff menu manager rebuilt the full catalog `innerHTML` on every search keystroke/filter/mutation. Now keyed targeted updates: per-card swap by `data-menu-item`, per-group list reconcile, group show/hide by `data-section`, controls patched in place (counts/`aria-pressed`/`is-active`). Focus/caret snapshot-restore retained. |
| 3 | Low | performance | Cart rebuilt all rows (photos/buttons) per stepper tap. Fast path patches quantity/amount/disabled in place when only quantities changed; full rebuild + focus restore retained for add/remove. |
| 4 | Low | performance | Dashboard `fitValues`/`diagonals` forced layout per render; WeakMap cache keyed by DOM node could never hit after `innerHTML` rebuilds. Cache now keyed by text+scope width (Map), re-applies cached scales without layout reads; resize clears the key. |
| 5 | Low | bug | Menu cards showed "From ₱X" for any variant item even when the cheapest variant is ₱0 and the displayed price is the exact base price. `from` now true only when `displayPrice !== item.price`. |
| 6 | Low | performance | Storefront live-price fetch sent `cache:'no-store'` on every load. Dropped (default HTTP caching); doc is best-effort. |
| S1 | Low | reliability | Pre-auth order-status probe cap 600/min per IP could false-throttle ~150 legitimate receipt tabs behind one carrier-NAT IP. Raised to 2400/min; per-order post-token cap unchanged. |
| S3 | Low | bug | Category-chip `::after` tap zone overhung 7px vs 8px neighbour gap, so taps in the overlap band could hit the adjacent chip. Overhang reduced to 3px. |

## Validation

- `npm run ci` — all 14 executed steps PASS: functions TypeScript build +
  lint + unit tests; app Astro check + lint + build; storefront tests
  (incl. updated `audit-fixes` cart in-place/focus test); Firestore rules
  emulator tests; derived-views emulator tests; E2E order + staff + fees +
  nav flows in real Chrome on ephemeral emulators.
- Screenshots at 320/390/1440px (home, `/menu/`, kiosk menu, cart) captured
  with `tool/screenshot.mjs` against the built site and published to the
  `evidence` branch; embedded in the PR body. Visually verified: no overflow,
  no layout breakage, cash-only copy reads correctly, chip gap clean at 320px.
- `node tool/check_pr_proof.mjs --body-file <pr-body>` passes locally.
