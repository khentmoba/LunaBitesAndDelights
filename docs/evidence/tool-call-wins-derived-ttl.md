# TOOL CALL WINS — Derived views test cache-TTL wait

## History audit (project ed524666, root threads)

Parsed `orchestration_v2_projection_turn_items` from the T3 state DB (63,888 tool calls, 144.5h total tool time; 30,940 root-thread calls, 104.2h).

- `rules › Derived views tests (Functions + Firestore emulators)`: **111 runs, 3,587s total, mean 32.3s, p50 30s, p90 46s**.
- `functions/test/emulator/derived-views.test.js` had four fixed `setTimeout(MENU_CONFIG_CACHE_TTL_MS + 250)` waits (5.25s each = **21s of pure sleep per run**). Across the 111 recorded runs that is ~39 minutes of waiting on a cache TTL.

## Change

- `functions/src/menu/overrides.ts`: `MENU_CONFIG_CACHE_TTL_MS` keeps its production default of **5,000ms**, but accepts a positive numeric `LUNA_MENU_CONFIG_CACHE_TTL_MS` override.
- `functions/package.json`: `test:derived` passes `--env LUNA_MENU_CONFIG_CACHE_TTL_MS=100` through `tool/with-java21.mjs` to the emulator session (the test process and Functions emulator both see it).
- Production behavior is unchanged when the env var is unset.

## Before / after (measured locally, same worktree)

| Check | Before | After |
|---|---|---|
| `npm --prefix functions run test:derived` wall time | **59.4s** | **23.9s** (2.5x) |
| `node --test` duration inside emulator | **30.2s** | **10.8s** (2.8x) |
| `placeOrder contact-edit retry` test | **10.83s** | **1.01s** (10.7x) |
| `placeOrder stale-price retry` test | **10.71s** | **0.89s** (12.0x) |
| `MENU_CONFIG_CACHE_TTL_MS` with env unset | 5000 | **5000** (verified from built `functions/lib/menu/overrides.js`) |

All 9 derived-view tests pass after the change.

## Risk

Low: test-only env override; production default remains 5s and no product behavior changes when the env var is unset.
