# Staff navigation performance

Every staff nav click used to be a full document reload: the page went blank,
re-downloaded the Firebase SDK, re-ran the sign-in gate, and only then asked
the server for the screen's data. This records what was slow, what changed, and
what the change measured.

## Root cause

`/staff/kds`, `/staff/dashboard`, `/staff/menu`, `/staff/analytics`,
`/staff/lifetime` and `/staff/notes` were six separate documents. A click on
the workspace nav therefore cost, in order:

1. A document round trip. The new HTML shipped an empty `<div id="app">`, so
   the screen was white until JavaScript ran.
2. A fresh module graph. The Firebase Auth chunk alone is 581 KB minified, and
   it had to be parsed and executed again on every page.
3. A fresh sign-in gate. `gate()` awaited `hasStoredStaffUser()` (IndexedDB)
   and `onAuthStateChanged` + `getIdTokenResult()` before mounting anything.
4. A cold screen mount. Each screen fetched its data from scratch and rendered
   a loading state until the callable answered.

Nothing was cached between pages, because there was no "between".

## What changed

| File | Change |
| --- | --- |
| `app/src/staff/router.ts` (new) | One document, one mounted screen. Intercepts same-origin clicks on staff links, pushes history, disposes the old screen and mounts the new one. Prefetches screen chunks on pointer intent and on idle. Restores scroll, sets the title, announces the route, focuses the new heading. Falls back to a real page load if a chunk fails. |
| `app/src/staff/gate.ts` | Mounts the workspace on the first frame from a role mirrored in `localStorage`, then lets Firebase Auth confirm or reject it. Starts and stops the router instead of a one-shot mount. |
| `app/src/staff/session.ts` | `cachedStaff()` reads the mirrored role; `currentStaff()` falls back to it; the mirror is written on every role change and cleared on logout. |
| `app/src/staff/cache.ts` (new) | Stale-while-revalidate store: last payload in memory, bounded mirror in `sessionStorage`, cleared on logout. |
| `app/src/staff/{kds,dashboard,reports,notes,menu-manager}.ts` | Each screen paints its cached payload on mount and revalidates in the background, so a revisit is instant and still fresh. |
| `app/src/layouts/Staff.astro` | Renders a loading placeholder inside `#app` instead of an empty div, and imports all five workspace stylesheets (a swapped screen's `<head>` never loads). |
| `app/src/staff/{ui,nav}.ts` | `go()` routes staff paths through the router; `cameFromApp()` knows about in-document navigation; the nav re-applies an in-flight Telegram send on remount. |
| `app/src/kiosk/firebase.ts` | Emulator ports come from the build env, so a worktree whose 8080 is taken can still run the emulators. |

## Measurements

`tool/staff_nav_probe.mjs` serves the built site with the real `firebase.json`
cache rules, signs in through the Auth/Functions emulators, clicks the staff
nav, and records what each click costs. Warm = a screen the session has already
opened; cold = the first click into it. Medians of three rounds, 1440×900.

### Localhost

| Screen | Before (warm) | After (warm) |
| --- | --- | --- |
| Overview | 115 ms | 4 ms |
| Menu | 154 ms | 18 ms |
| Reports | 171 ms | 4 ms |
| Notes | 140 ms | 2 ms |
| **Median** | **147 ms** | **4 ms** |

**~37× faster.** Document loads per click went from 1 to 0, and bytes fetched
per click from ~39 KB to ~0.3 KB. First visits (`cold`) stop blanking the page:
the white window drops from 147 ms to 3 ms.

### Slow 4G, 4× CPU throttle

| Screen | Before (warm) | After (warm) |
| --- | --- | --- |
| Overview | 340 ms | 44 ms |
| Menu | 457 ms | 144 ms |
| Reports | 571 ms | 41 ms |
| Notes | 530 ms | 30 ms |
| **Median** | **494 ms** | **43 ms** |

**~11× faster.** More importantly, the white-screen window is gone:

| | Before | After |
| --- | --- | --- |
| Samples with no screen in the DOM | 14 | **0** |
| Document loads per click | 1 | **0** |
| Bytes per click | ~38 KB | ~0.3 KB |
| Cold-start boot (reload → board) | 467 ms | **156 ms** |

The remaining Menu cost is its own catalogue render, not navigation: the screen
builds ~75 item cards in one `innerHTML`. It is unchanged work that used to be
hidden behind a 457 ms page reload.

Run to run these move by ±20 ms; the numbers above are the last full runs in
`staff-nav-{before,after}{,-4g}.json`.

The cold rows in the raw JSON are dominated by the Functions emulator starting
a cold instance (1.2–2.5 s either way) and are not a navigation measurement.

## Reproducing

```bash
PUBLIC_FIREBASE_EMULATORS=1 npm --prefix app run build
npm --prefix functions run build

# after
npm run perf:staff-nav

# the same, on a slow phone
node tool/with-java21.mjs --ephemeral-emulators npm exec --no -- firebase-tools \
  emulators:exec --project demo-lunaexpress --only auth,firestore,functions \
  "node tool/staff_nav_probe.mjs --label=after-4g --repeats=2 --net=slow4g --cpu=4"

# before: build the merge-base in another worktree the same way, then
node tool/with-java21.mjs --ephemeral-emulators npm exec --no -- firebase-tools \
  emulators:exec --project demo-lunaexpress --only auth,firestore,functions \
  "node tool/staff_nav_probe.mjs --label=before --site=<baseline>/build/app"
```

The emulators start on ephemeral ports and the static server rewrites the
build's baked-in ports, so this runs next to a dev server holding 8080.

## Behaviour checks

`npm run check:staff-nav` (44 checks, all passing) drives the real app and
asserts the contract the router now owns: each nav link renders its screen in
one document, the URL, `aria-current`, title and ground colour follow, Back and
Forward restore the right screen, a revisit paints cached data, and logout
returns to the kiosk — with no console errors.

`npm run e2e:staff` still passes: wrong PIN rejected, right PIN opens the board,
START PREPARING and MARK AS READY move a real order through `updateOrderStatus`,
the dashboard reads today's numbers, and logout clears the Auth row.

Screenshots at the supported viewports: `ts-staff-nav-dashboard-{390,768,1440}.png`,
`ts-staff-nav-menu-{390,768,1440}.png`, `ts-staff-nav-kds-{390,768,1440}.png`.

## Trade-offs

- **All five workspace stylesheets load with the first staff page.** 68 KB of
  HTML (12.7 KB gzipped) instead of 22–38 KB. A swapped screen's `<head>` never
  loads, so a missing stylesheet would render an unstyled screen; the total is
  smaller than a shift used to download across five pages. On a cold localhost boot the two
  builds land within noise of each other (123–188 ms across runs); on slow 4G
  the reload-to-usable-board time drops from 467 ms to 156 ms.
- **The mirrored role can be stale for a moment.** It only decides what to
  draw: Firestore rules and every callable still check the real session, and
  the gate flips to sign-in as soon as Auth disagrees.
- **A staff change starts from an empty cache.** When the token's identity changes
  or the session ends, the gate tears the mounted screen down and drops the
  previous session's payloads, so a shared tablet never paints one staff
  member's notes for the next.
- **Cached payloads can be stale for one paint.** Every screen revalidates
  immediately; the cache only decides what is on screen while it does.
- **Menu Manager still re-reads its config on each visit** (`cache: 'no-store'`
  on the Firestore REST endpoint). It paints from cache first, so this no
  longer blocks the screen; making it conditional would risk stale prices.
