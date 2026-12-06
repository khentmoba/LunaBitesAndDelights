# Dead Code, Orphaned Scripts, and Duplicate Helper Cleanup

## Scope

Behavior-preserving removal of dead code, orphaned root/tool scripts, unreferenced legacy Flutter kiosk images, and duplicate helpers across `app/`, `functions/`, `tool/`, and `test/`.

### Deleted Files & Assets
- `deploy.sh`, `deploy.bat` (orphaned manual deploy scripts superseded by GitHub Actions merge deploy)
- `tool/parity/to_webp.py`, `tool/parity/sw_retire.mjs`, `tool/font_render_diff.mjs` (one-off Flutter cutover / kerning verification scripts with zero live references)
- 47 unreferenced legacy Flutter images in `app/public/kiosk/images/` (445.9 KB; bulk-copied in `#62` and never referenced by `app/src/data/menu.ts`, pages, styles, or tests)

### Dead Code & Duplicate Helper Consolidation
- `functions/src/menu/overrides.ts`: removed unused `loadMenuOverrides()`
- `functions/src/payments/paymongo.ts`: inlined single-caller wrapper `fetchCheckoutSession()` into `fetchSessionPayments()`
- `functions/src/util/security.ts`: consolidated three fixed-window rate-limit transactions (`enforceFixedWindowRateLimit`, `recordWindowFailure`, `checkAndRecordWindowFailure`) into `updateFixedWindow()` and shared scrypt/legacy-sha256 verification helpers between `verifyPassword` and `verifyPasswordAsync`
- `app/src/kiosk/menu-overrides.ts`: removed unused `clearMenuConfigCache()` and `fetchMenuOverrides()`
- `app/src/kiosk/dom.ts`, `app/src/kiosk/fee-sheet.ts`, `app/src/staff/ui.ts`: unified `icon()` in `dom.ts` and re-exported from `staff/ui.ts`
- `app/src/staff/console.ts`: reused `SUCCESS`, `ERROR`, `WARNING`, `PLATE` from `staff/ui.ts`
- `tool/parity/cdp.mjs`: extracted shared CDP client, CLI flag parser, and emulator static site server used across `tool/parity/{order_e2e,staff_e2e,fees_e2e,shoot}.mjs`, `tool/staff_nav_check.mjs`, and `tool/staff_nav_probe.mjs`
- `tool/parity/shoot.mjs`, `tool/check_pr_proof.mjs`, `tool/perf_probe.mjs`, `tool/staff_nav_probe.mjs`, `tool/kern_pairs.mjs`, `tool/publish_evidence.mjs`, `tool/parity/emulator_ports.mjs`: removed dead Flutter paths/modes, unreachable/write-only lines, and unused `export`s
- `test/site/staff.test.mjs`: removed 5 redundant dynamic `import('node:module')` calls

## Verification

- `npm --prefix functions run build && npm --prefix functions run lint && npm --prefix functions test` — 221/221 unit tests passed
- `npm --prefix functions run test:rules` & `npm --prefix functions run test:derived` — Firestore rules and derived-views emulator suites passed
- `npm --prefix app run check && npm --prefix app run lint && npm --prefix app run build` — 0 errors, 0 warnings, 19 pages built
- `npm run test:site` — 173/173 storefront/kiosk/staff/file-refs tests passed
- `node tool/screenshot.mjs --serve build/app /kiosk/menu/ 390 844` & `1440 900` — rendered kiosk menu verified with all active menu images intact
