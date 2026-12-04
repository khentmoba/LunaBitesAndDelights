# Evidence: Retro Environment Checks & Tooling

Date: `2026-12-04`
Branch: `t3/project-retrospective`

## Scope

- `test/site/app.test.mjs`: validates that every local asset URL (`img[src]`, `script[src]`, `source[srcset]`, `img[srcset]`, `link[rel=preload|modulepreload|stylesheet|icon|manifest]`) in `build/app/**/*.html` resolves to a file on disk.
- `test/site/file-refs.test.mjs`: validates `npm run <script>` and `--prefix app|functions` script names referenced in tracked docs and code against `package.json`, `app/package.json`, and `functions/package.json`. Removed the now-enforced prose bullet from `CODING_STANDARDS.md`.
- `functions/scripts/check-firestore-indexes-drift.js`, `functions/test/check_firestore_indexes_drift.test.js`, `functions/package.json`, `.github/workflows/rules-drift.yml`, `docs/DEPLOYMENT_STATE.md`: adds read-only composite index drift detection against production Firestore (`npm --prefix functions run check:indexes-drift`).
- `package.json`, `AGENTS.md`: exposes `npm run e2e:order` and `npm run e2e:staff` wrappers for `tool/parity/` and sharpens the `docs/ARCHITECTURE.md` pointer.

## Verification Results

1. **Live read-only composite index drift check (`npm --prefix functions run check:indexes-drift`):**
   - Exited `0`: `OK: all 1 composite index(es) in firestore.indexes.json are READY in production.`
   - Reported 3 legacy live-only composite indexes (`pasugo_sessions`, `pasugo_errands`) as informational notes without false-failing.
2. **Site & script-reference tests (`npm run test:site`):**
   - `149 passed, 0 failed` including `every local asset URL in built HTML resolves to a file in build/app` and `npm script names referenced in docs and code exist in package.json`.
3. **Full local CI (`npm run ci`):**
   - Verified clean pass across `functions` (build, lint, unit tests including `check_firestore_indexes_drift.test.js`, emulator rules & derived tests) and `site` (app lint, check, build, storefront tests).
