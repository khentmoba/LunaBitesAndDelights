# Site Performance Optimization Evidence

## Summary

End-to-end load, paint, network, and runtime performance pass across the storefront (`/` and `/menu/`), kiosk (`/kiosk/*`), staff app (`/staff/*`), and Cloud Functions (`getLifetimeSalesReport`).

## Key Changes

- **Fonts & FOIT elimination:** Subset the 7 static kiosk/staff WOFF2 fonts (`Bricolage-*`, `Caveat-*`) from `203.8 KB` to `99.5 KB` (-51%), switched `app/src/kiosk/tokens.css` from `font-display: block` to `swap` with metric-matched fallbacks, and scoped font preloads per route in `app/src/layouts/Kiosk.astro`.
- **AVIF assets & LCP priority:** Encoded all 110 kiosk menu images to AVIF (`1488.8 KB -> 652.7 KB`, -56%) and `pink-wash.avif` (`15.2 KB -> 4.1 KB`, -73%); wired `<picture>` with AVIF + WebP fallback across `app/src/pages/kiosk/menu.astro`, `app/src/pages/kiosk/cart.astro` (with `<source>` removal in the fallback error handler), `app/src/pages/kiosk/index.astro`, and staff logos (`login.ts`, `dashboard.ts`, `kds.ts`); added `image-set()` for the pink wash background and `content-visibility: auto` on below-fold sections and menu cards.
- **Modulepreload & chunk consolidation:** Grouped 10 tiny shared client modules into one `luna-core` chunk and added an `astro:build:done` integration in `app/astro.config.mjs` to emit `<link rel="modulepreload">` for static ES imports on every built page.
- **Staff first paint & lazy screens:** Updated `app/src/staff/gate.ts` to render the login gate immediately when IndexedDB has no stored staff user, lazy-loaded heavy staff screens (`kds.ts`, `dashboard.ts`, `reports.ts`, `notes.ts`) behind the gate with rejection recovery, and added API preconnects.
- **Kiosk service worker & caching:** Added `app/public/kiosk/kiosk-sw.js` (cache-first for `/_astro/`, fonts, and images; stale-while-revalidate for `/kiosk/*` HTML; registered on load via `app/src/kiosk/inactivity.ts` and `app/src/pages/kiosk/index.astro`), `no-cache` header for `kiosk-sw.js`, 24h `Cache-Control` for `/manifest.webmanifest` in `firebase.json`, and Speculation Rules `prerender` on `/` and `/menu/`.
- **Cloud Functions hot path:** Parallelized `isDailyStatsBackfilled` and the `dailyStats` query in `functions/src/reporting/lifetime_report.ts`.

## Measured Benchmarks (Headless Chrome · Slow 3G 400 kbps / 400 ms RTT / 4x CPU)

### True-Cold (Empty Cache, Service Worker Bypassed)

| Route | Metric | Before | After | Improvement |
| --- | --- | ---: | ---: | ---: |
| `/kiosk/` | LCP | `3988 ms` | `1848 ms` | **2.2x faster** |
| `/kiosk/` | Load / Wire | `4287 ms` / `171.4 KB` | `2221 ms` / `72.4 KB` | **1.9x faster / -58% bytes** |
| `/kiosk/menu/` | DCL | `6859 ms` | `1834 ms` | **3.7x faster** |
| `/kiosk/menu/` | LCP | `3816 ms` | `2032 ms` | **1.9x faster** |
| `/kiosk/menu/` | Load / Wire | `7335 ms` / `318.2 KB` | `4138 ms` / `165.6 KB` | **1.8x faster / -48% bytes** |
| `/kiosk/checkout/` | LCP / DCL | `2404 ms` / `2371 ms` | `1716 ms` / `1690 ms` | **1.4x faster** |
| `/staff/` | FCP / LCP | `>3600 ms` (unpainted) | `1728 ms` | **>2.1x faster** |
| `/staff/` | DCL | `3065 ms` | `1682 ms` | **1.8x faster** |
| `/menu/` | Cold TBT | `46 ms` | `18 ms` | **2.6x lower** |
| `/` | Cold TBT | `187 ms` | `159 ms` | **-15%** |

### Warm / Repeat Visit (Service Worker + Browser Cache Active)

| Route | Metric | Cold Baseline | Warm After | Improvement |
| --- | --- | ---: | ---: | ---: |
| `/kiosk/` | LCP / Load | `3988 ms` / `4287 ms` | `44 ms` / `43 ms` | **90.6x / 99.7x faster** |
| `/kiosk/menu/` | LCP / Load | `3816 ms` / `7335 ms` | `76 ms` / `96 ms` | **50.2x / 76.4x faster** |
| `/kiosk/checkout/` | LCP / Load | `2404 ms` / `3247 ms` | `72 ms` / `60 ms` | **33.4x / 54.1x faster** |
| `/staff/kds/` | LCP / Load | `244 ms` (prior SW) | `64 ms` / `38 ms` | **3.8x faster** |
| `/staff/dashboard/` | LCP / Load | `216 ms` (prior SW) | `76 ms` / `37 ms` | **2.8x faster** |
| `/` | Warm Wire Bytes | `2794 B` | `1433 B` | **2.0x smaller** |

## Verification

- `npm run ci`: 12/12 executed steps passed (Functions TypeScript build, lint, unit tests, vulnerability audit; Firestore rules & derived-views emulator tests; Astro typecheck, ESLint including `kiosk-sw.js`, build, vulnerability audit, 132/132 site tests).

## Visual Proof

![Storefront mobile 390px](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/perf-opt-home-390.png?raw=true)
![Kiosk splash mobile 390px](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/perf-opt-kiosk-390.png?raw=true)
![Kiosk menu mobile 390px](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/perf-opt-kiosk-menu-390.png?raw=true)
![Kiosk menu desktop 1440px](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/perf-opt-kiosk-menu-1440.png?raw=true)
![Staff login mobile 390px](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/perf-opt-staff-390.png?raw=true)
