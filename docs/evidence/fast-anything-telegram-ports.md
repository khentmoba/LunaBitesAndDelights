# fast-anything experiment: Telegram markdown helpers (local only)

Branch `t3/fast-anything` (ports + bench at `997b165`). This records a fast-anything
experiment. It does not change production behavior: the enable switch lives
only in the gitignored `functions/lib/` build output, which the Firebase
predeploy rebuilds from TypeScript on every deploy.

## What was ported

- `functions.lib.telegram_api.escapeMd` — `functions/src/telegram_api.ts`
  `escapeMd` (MarkdownV2 escaping via regex replace). Rust port:
  `.fast/ports/functions.lib.telegram_api.escapeMd/src/lib.rs`.
- `functions.lib.telegram_api.stripMarkdownV2` — inverse unescape. Rust port:
  `.fast/ports/functions.lib.telegram_api.stripMarkdownV2/src/lib.rs`.

Both are napi-rs crates taking the raw JS value (`Unknown`) so the
non-finite/undefined inputs survive the boundary. Verified by fast-anything
`verify` replaying recorded calls plus derived/edge cases (strings and
ordinary finite numbers; the probe's workload domain):

| Function | Cases | Result | Per-call (original → Rust) |
|---|---|---|---|
| `escapeMd` | 759 (500 recorded, 259 derived/edge) | 759/759 pass | 21.3µs → 9.3µs (2.3×) |
| `stripMarkdownV2` | 708 (500 recorded, 208 derived/edge) | 708/708 pass | 17.1µs → 11.4µs (1.5×) |

Beyond the replay domain, both ports match the JS originals on:
`NaN`/`±Infinity`/`undefined`/`null` (escapeMd coerces like
`String(text ?? '')`; stripMarkdownV2 throws like `text.replace`),
JS `Number#toString` exponent thresholds (`1e21` → `1e+21`,
`9.99e-7` stays exponent form, `1e20`/`1e-6` stay plain), and
array/object coercion for escapeMd (`[1,2]` → `1,2`,
`{}` → `[object Object]`). Known divergence: lone-surrogate strings
are lossy through the UTF-16 → UTF-8 napi conversion (unreachable for
well-formed Firestore strings).

## Workload

`.fast-probe.mjs` (repo root) exercises pure compiled functions in
`functions/lib/` with synthetic data: daily aggregation over 2000 orders,
Telegram escaping/stripping/splitting on ~400-line texts, order
fingerprints, fee validation, notification formatting, menu normalization,
and PayMongo helpers.

Reproducing the enabled run from a fresh clone requires the local
fast-anything enablement (the `.node` builds and the `functions/lib`
switch hooks are gitignored and not reproducible from this branch alone):

```text
npm --prefix functions run build            # produces functions/lib
fast-anything scan -- node .fast-probe.mjs  # profile
fast-anything port functions.lib.telegram_api.escapeMd
fast-anything port functions.lib.telegram_api.stripMarkdownV2
# write src/lib.rs in each .fast/ports/<id>/ crate as committed here
fast-anything verify functions.lib.telegram_api.escapeMd
fast-anything verify functions.lib.telegram_api.stripMarkdownV2
fast-anything enable functions.lib.telegram_api.escapeMd
fast-anything enable functions.lib.telegram_api.stripMarkdownV2
node .fast-probe.mjs                        # ports on (hooks in functions/lib)
FAST_ANYTHING_DISABLE=1 node .fast-probe.mjs  # originals
```

Note: `npm run ci` rebuilds `functions/lib` clean and removes the enable
hooks, so re-run `enable` afterwards. A probe run without the hooks
silently measures the JS originals; the identical-sink check below only
proves on/off equivalence when both runs had the hooks in place.

Profiled run under the profiler: ~2.7s. `escapeMd` was 47% total /
37% self; `stripMarkdownV2` 3.3% / 2.4%.

Bench (`fast-anything bench`, 5 rounds, original run twice + Rust once per
round in rotated order, A/A control +1.2% median, i.e. noise band):

- Wall: 1.96s → 1.44s median = **1.36×** (middle half 1.32–1.38×)
- CPU time: 2.16s → 1.59s = **1.36×**
- Verdict: faster. Full report: `.fast/report.md` + `.fast/report.svg`.

Re-run spot check after committing (same sink value, so outputs identical
with ports on vs off; timings vary by machine load):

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
`menu.overrides.normalizeCustomMenuItems` was callee-bound (11.0% total,
1.0% self) and not worth porting.

## Why this does not ship

Real calls pass short fields (names, totals) a few times per order, while
requests wait on Firestore, PayMongo, and Telegram `fetch`. The measured
win comes from long synthetic strings. Productionizing would require Linux
`.node` binaries in the functions deploy bundle plus a TypeScript fallback
loader — effort and deploy risk for ~zero production gain. The value here
is the record: ports, probe, and numbers, reproducible locally after the
enable steps above (compare with `FAST_ANYTHING_DISABLE=1`).

Undo locally: `fast-anything disable functions.lib.telegram_api.escapeMd`
(and `stripMarkdownV2`), or set `FAST_ANYTHING_DISABLE=1` for one run.
