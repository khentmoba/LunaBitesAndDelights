# Asset & request-path performance (2026-12-08)

Scope: the kiosk/staff font payload, storefront → kiosk link canonicalisation, the
`placeOrder` Firestore round trips, and the static image cache policy. Baseline:
`509d374`.

## 1. One variable Bricolage file instead of five static instances

**Change.** `app/public/kiosk/fonts/Bricolage-400..800.woff2` (five files, 62,232 B)
were replaced by `Bricolage-var.woff2` (25,084 B, `wght` 400–800). `tokens.css` declares
one `@font-face` with `font-weight: 400 800`; `Kiosk.astro`, `Staff.astro` and
`/kiosk/` preload the one file. `tool/build_kiosk_fonts.py` rebuilds it from the
upstream variable font at opsz 20 / wdth 100, subset to
`tool/fonts/kiosk-charset-bricolage.txt` (the union of the retired instances, 113
codepoints, asserted by the build script).

**Measured with headless Chrome (CDP `Network` domain, one cold profile per run):**

| Page | Before | After |
|---|---|---|
| `/kiosk/menu/` | 5 font requests, 62,280 B | 2 font requests, 36,052 B |
| `/staff/` | 4 font requests, 49,380 B | 2 font requests, 36,052 B |

Both pages also fetch `material-icons.woff2` (10,816 B), which is unchanged. Bricolage
bytes on `/kiosk/menu/` fall 51,464 B → 25,236 B (−51%) and its requests 4 → 1.

**No visual regression.** The same pages were captured before and after at 390×844,
768×1024 and 1440×900 (`node tool/screenshot.mjs`, `node tool/png_diff.mjs`). A repeat
capture of the same build is pixel-identical on `/kiosk/menu`, so the remaining delta is
the font, not capture noise:

| Page | Pixels differing | Max channel delta |
|---|---|---|
| `/kiosk/menu/` 390 | 0.58% | 98 |
| `/kiosk/menu/` 768 | 0.33% | 98 |
| `/kiosk/menu/` 1440 | 0.20% | 98 |
| `/staff/` 390 | 0.12% | 80 |
| `/staff/` 1440 | 0.03% | 80 |
| `/kiosk/cart/` 390 | 0.01% | 29 |

The difference is glyph antialiasing, not layout: comparing the variable font instanced
at each weight against the retired static files shows identical outlines at 800 and a
maximum of 1.5 font units (≈0.0015 em) at 400–700, with ±1 unit advance differences on a
minority of glyphs — the retired instances were cut from an earlier upstream revision.
Line breaks, card sizes and positions are unchanged in the diffs.

Caveat stays on its two static instances: subsetting the upstream variable Caveat keeps
about twice the glyphs through its `calt` closure, so the variable file (59 KB) is larger
than both statics together (37 KB).

## 2. Storefront and kiosk links use the canonical trailing-slash URL

**Change.** Every document-level link into a directory route now ends in `/`
(`/kiosk/menu/`, `/kiosk/cart/`, `/kiosk/checkout/`, `/kiosk/map/`, `/kiosk/gcash/`,
`/kiosk/receipt/`, `/staff/kds/`), including `location.assign`/`replace` and the
`popTo()` fallbacks.

**Why.** The build writes `kiosk/menu/index.html`, and the Hosting config leaves
`trailingSlash` unspecified, which per the Hosting docs means "Hosting only uses trailing
slashes for directory index files". A request for `/kiosk/menu` is therefore a 301 to
`/kiosk/menu/` before the page is sent — one extra round trip on the storefront's primary
CTA. The same URL shape is what the `/` page's Speculation Rules prerender
(`/kiosk/menu/`, `/kiosk/`, `/menu/`) and the kiosk splash's prefetch already use, so the
prerendered document is now the one the click actually requests.

**Verified.** `build/app/index.html` contains five `href="/kiosk/menu/"` links and the
tally script rewrites its href to `/kiosk/menu/?pick=…`; `build/app/kiosk/menu/index.html`
links to `/kiosk/cart/` and `/staff/kds/`.

## 3. `placeOrder` no longer pays for two serial Firestore reads

**Change.** `functions/src/orders/place_order.ts` starts the idempotency read and
`loadMenuConfig()` together and awaits both, instead of awaiting the idempotency lookup
before starting the menu read.

**Why.** On a cache-cold instance a new order took rate-limit transaction → idempotency
`get()` → `config/menuOverrides` `get()` → order transaction. The first two reads are
independent, so the change removes one Firestore round trip from the kiosk checkout path.
The deduplicated-retry path now also warms the menu cache, which the next order on that
instance reuses. Trade-off: that path also awaits `loadMenuConfig()`, so a transient
`config/menuOverrides` read error on a cache-cold instance turns a deduplicated retry that
previously returned the existing order into an `internal` error; the retry is safe to repeat
once the config read succeeds. Moving the read below the dedupe check was rejected because
the discarded promise would float unhandled.

**Verified.** `npm --prefix functions test` (225 tests) and `tsc` pass; the existing
idempotency and pricing suites cover both branches.

## 4. Static images cache for a week instead of a day

**Change.** `firebase.json`: `**/*.@(webp|avif|png|jpg|jpeg|svg|ico)` now uses
`public, max-age=604800, stale-while-revalidate=604800` (was `max-age=86400`).

**Why.** Menu thumbnails and the storefront photos are stable, unhashed filenames, so
`/_astro/**`-style immutable caching would risk a year of staleness on a replaced photo.
A week plus a week of stale-while-revalidate removes ~85% of the conditional revalidations
a returning kiosk or storefront visitor makes without pinning a replaced image.

## Deliberately not changed

- **Per-card KDS patching (was listed as item 5).** `renderBoard()` already skips columns
  whose HTML is unchanged, preserves `scrollTop`, and the 30 s age tick patches
  `[data-age]` in place rather than re-serialising cards. The remaining rebuild on a
  status tap is one column of string building (~1 ms) — not worth the regression risk.
- **Lazy function-module loading (`PERF-02`).** Every handler's `onCall` options
  (secrets, timeout, region) live in its own module; making the exports lazy means
  duplicating those options in `index.ts` or splitting codebases. Deferred, as the
  baseline already records.
- **`kds_orders` composite index (`PERF-01`).** Needs a production index deploy; the
  code already uses a single-field `status in [...]` query that needs no composite index.
