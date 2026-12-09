# fast-anything experiment: Telegram markdown helpers (local only)

Branch `t3/fast-anything`, commit `0721876`. This records a fast-anything
experiment. It does not change production behavior: the enable switch lives
only in the gitignored `functions/lib/` build output, which the Firebase
predeploy rebuilds from TypeScript on every deploy.

## What was ported

- `functions.lib.telegram_api.escapeMd` — `functions/src/telegram_api.ts`
  `escapeMd` (MarkdownV2 escaping via regex replace). Rust port:
  `.fast/ports/functions.lib.telegram_api.escapeMd/src/lib.rs`.
- `functions.lib.telegram_api.stripMarkdownV2` — inverse unescape. Rust port:
  `.fast/ports/functions.lib.telegram_api.stripMarkdownV2/src/lib.rs`.

Both are napi-rs crates (`serde_json` in/out). Verified by fast-anything
`verify` replaying recorded calls plus derived/edge cases:

| Function | Cases | Result | Per-call (original → Rust) |
|---|---|---|---|
| `escapeMd` | 759 (500 recorded, 259 derived/edge) | 759/759 pass | 22.7µs → 10.1µs (2.3×) |
| `stripMarkdownV2` | 708 (500 recorded, 208 derived/edge) | 708/708 pass | 17.2µs → 11.1µs (1.5×) |

## Workload

`.fast-probe.mjs` (repo root) exercises pure compiled functions in
`functions/lib/` with synthetic data: daily aggregation over 2000 orders,
Telegram escaping/stripping/splitting on ~400-line texts, order
fingerprints, fee validation, notification formatting, menu normalization,
and PayMongo helpers. Run: `node .fast-probe.mjs` (requires
`npm --prefix functions run build` first).

Profiled run under the profiler: ~2.15s. `escapeMd` was 46.5% total /
37.2% self; `stripMarkdownV2` 2.9% / 2.2%.

Bench (`fast-anything bench`, 5 rounds, original run twice + Rust once per
round in rotated order, A/A control −1.4% median, i.e. noise band):

- Wall: 1.96s → 1.43s median = **1.39×** (middle half 1.33–1.45×)
- CPU time: 2.17s → 1.53s = **1.42×**
- Verdict: faster. Full report: `.fast/report.md` + `.fast/report.svg`.

Re-run spot check after committing (same sink value, so outputs identical
with ports on vs off):

```text
$ node .fast-probe.mjs
done in 1039ms sink=1041048639.3971558
$ FAST_ANYTHING_DISABLE=1 node .fast-probe.mjs
done in 1508ms sink=1041048639.3971558
```

## Ported but not enabled (slower, dropped from this branch)

Verified against recordings but slower than the JS original because the
napi/serde boundary costs more than these tiny bodies save. Their crates
were removed; numbers kept here for the record:

- `daily_stats.statsItemKey` — 800/800 pass, 0.35× (181ns → 513ns)
- `orders.place_order.orderPayloadFingerprint` — 500/500 pass, 0.10×
  (2.1µs → 20.2µs; Node crypto SHA-256 is already native)
- `reporting.daily_stats.contributionOf` — 500/500 pass, 0.07×
  (1.4µs → 19.4µs)

Blocked by fast-anything: `daysFromOrders` / `dayDeltas` return a `Map`;
`applyToDay` mutates its arguments in place.
`menu.overrides.normalizeCustomMenuItems` was callee-bound (10.3% total,
1.0% self) and not worth porting.

## Why this does not ship

Real calls pass short fields (names, totals) a few times per order, while
requests wait on Firestore, PayMongo, and Telegram `fetch`. The measured
win comes from long synthetic strings. Productionizing would require Linux
`.node` binaries in the functions deploy bundle plus a TypeScript fallback
loader — effort and deploy risk for ~zero production gain. The value here
is the record: ports, probe, and numbers, reproducible locally with
`FAST_ANYTHING_DISABLE=1` to compare against the original.

Undo locally: `fast-anything disable functions.lib.telegram_api.escapeMd`
(and `stripMarkdownV2`), or set `FAST_ANYTHING_DISABLE=1` for one run.
