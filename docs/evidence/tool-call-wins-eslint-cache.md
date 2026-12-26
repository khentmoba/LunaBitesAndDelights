# TOOL CALL WINS — ESLint incremental cache

## History audit (project ed524666, root threads)

Parsed `orchestration_v2_projection_turn_items` from the T3 state DB.

- `site › Lint (promise checks)` (app): 151 runs, 849s total, mean 5.6s.
- `functions › Lint (promise checks)`: 103 runs, 545s total, mean 5.3s.
- Combined: **254 lint runs, ~1,394s**; repeated lint runs in the same worktree re-parsed every file each time.

## Change

- `app/package.json` and `functions/package.json`: `lint` scripts now run `eslint --cache`.
- `.gitignore` ignores `.eslintcache` in the root, `app/`, and `functions/`.
- ESLint invalidates cache entries by file metadata/config; CI fresh checkouts still run a cold lint (no behavior change).

## Before / after (measured locally, same worktree)

| Check | Cold (first run) | Warm (repeat run) |
|---|---|---|
| `npm --prefix app run lint` | 4.51s | **1.10s** (4.1x) |
| `npm --prefix functions run lint` | 4.76s | **1.09s** (4.4x) |

Full gate: `npm run ci` passed (all 15 executed steps; cold lint unchanged).

## Risk

Low: lint scripts only add ESLint's built-in cache; cache files are gitignored and cold runs are unchanged.
