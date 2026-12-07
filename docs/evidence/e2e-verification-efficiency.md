# E2E & Local Verification Efficiency

## Summary of Changes

1. **Unified single-emulator E2E runner (`tool/e2e.mjs`, `npm run e2e`)**
   - Boots one ephemeral Firebase emulator session (`auth`, `firestore`, `functions`), auto-builds `functions` and a separate emulator storefront (`build/app-emu` via `LUNA_APP_OUT_DIR`), and runs `order`, `staff`, `fees`, and `nav` with Firestore/Auth REST resets between suites.
   - Leaves production `build/app` untouched and writes E2E artifacts to a temporary directory unless `--out=<dir>` is passed.
2. **Fixed stale menu fixture in `tool/parity/order_e2e.mjs` (and aligned `staff_e2e.mjs`, `fees_e2e.mjs`)**
   - Replaced stale `Milo Craze` (`variant: 'Oreo'`) with canonical `Milo Dinosaur` (`id: 'mc1'`, `variant: ''`).
   - Added a regression test in `test/site/ci-local.test.mjs` verifying `ORDER_E2E_CART` items match `app/src/data/menu.ts` and `GENERATED_MENU_PRICES`.
3. **Centralized emulator-build guard (`tool/parity/cdp.mjs`)**
   - Added `assertEmulatorBuild(siteDir)` and enforced it inside `startEmulatorSiteServer` (and reused it in `tool/staff_nav_check.mjs` and `tool/staff_nav_probe.mjs`) so no E2E script can accidentally run against a production build.
4. **Fast paint-ready & batch screenshot mode (`tool/screenshot.mjs`)**
   - Replaced the default 8,000 ms blind sleep with `document.readyState === 'complete'` + `document.fonts.ready` + `requestAnimationFrame` paint readiness (while keeping explicit `[waitMs]` supported).
   - Added `--shot <path>@<W>x<H>=<out.png>` batch mode to capture multiple viewports in one static server + one headless Chrome instance.
5. **Parallel local CI & worktree bootstrap (`tool/ci-local.mjs`)**
   - Parallelized `npm run setup` (`--setup-only`) across `.`, `app`, and `functions` with `--prefer-offline`.
   - Parallelized `npm run ci` (`site` lane alongside `functions` -> `rules` lane) while keeping deterministic `.ci-local.txt` job order.
   - Added `--fast` to skip network-bound `npm outdated`/`npm audit` steps during iteration (without overwriting `.ci-local.txt`).

## Before / After Proof

| Check | Before | After |
|---|---|---|
| `npm run e2e:order` | **FAILED** (`FirebaseError: Unknown item: Milo Craze [400]`, 85s with 2× 30s timeouts) | **PASSED** (`order` 8.8s inside `npm run e2e`, both Pickup & Delivery cash orders reach `/kiosk/receipt` with `errors: []`) |
| Full E2E (`order`, `staff`, `fees`, `nav`) | 4 separate emulator cold boots + manual `PUBLIC_FIREBASE_EMULATORS=1` rebuilds overwriting `build/app` | **73.1s total** via `npm run e2e` (1 emulator boot: `order` 8.8s, `staff` 12.9s, `fees` 14.4s, `nav` 21.5s, 47/47 nav checks passed) |
| 3-viewport static screenshots (`390`, `768`, `1440`) | 3× Chrome boots + 3× 8s default sleep (~25–30s) | **2.5s total** via `node tool/screenshot.mjs --serve build/app --shot ...` |
| Full `npm run ci` | **70.7s** (serial jobs) | **45.6s** (parallel lanes, all 12 executed steps passed; 6 skipped) |
| Fast iteration `npm run ci -- --fast` | N/A | **42.7s** (9 executed steps passed; 9 skipped, no network audit/outdated calls) |
