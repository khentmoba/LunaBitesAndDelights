# ⚡ t3-f8a7d599-ae9eedd6e777a2a5: 1.4× faster

Measured 2026-12-09 on AMD Ryzen 7 5700X 8-Core Processor (16 logical CPUs), Windows x86_64.

`node .fast-probe.mjs` went from **1.96s** to **1.43s** (median of 5 rounds, each running the original twice and Rust once in rotated order; middle half of the rounds 1.3–1.5×).

- CPU time 1.4×: **2.17s** → **1.53s** (user + system, the app and the processes it waits for)
- A/A control, the original against itself in the same rounds: -1.4% (middle half -4.7% to +0.7%); the Rust ports' change is clearly beyond that

![fast-anything report](report.svg)

| function | per call | checked against |
|---|---|---|
| `functions.lib.telegram_api.escapeMd` | **2.3×** (22.7µs → 10.1µs) | 759/759 replay cases, 500 recorded real calls |
| `functions.lib.telegram_api.stripMarkdownV2` | **1.5×** (17.2µs → 11.1µs) | 708/708 replay cases, 500 recorded real calls |

## How the ports were chosen

The last scan profiled `node .fast-probe.mjs`, which took **2.15s** under the profiler against **1.96s** without it (the original's median above): profiling made it run 1.1× as long. Shares are of that profiled run (`total` includes callees; `self` is the function's own body). They are not direct ratios: the profiler slows some code more than the rest, so a share isn't the part of the original's time a port can save.

| # | function | total | self | calls | outcome |
|---|---|---|---|---|---|
| 1 | `functions.lib.telegram_api.escapeMd` | 46.5% | 37.2% | - | ported and enabled |
| 2 | `functions.lib.menu.overrides.normalizeCustomMenuItems` | 10.3% | 1.0% | - | time is in its callees or I/O, not its own code (1.1% self of 10.3% total, 2% needed) |
| 3 | `functions.lib.reporting.daily_stats.daysFromOrders` | 7.5% | 0.6% | - | portable, not ported |
| 4 | `functions.lib.orders.place_order.orderPayloadFingerprint` | 4.1% | 2.1% | - | ported and verified, not enabled |
| 5 | `functions.lib.telegram_api.stripMarkdownV2` | 2.9% | 2.2% | - | ported and enabled |
| 6 | `functions.lib.reporting.daily_stats.statsItemKey` | 2.4% | 2.4% | - | ported and verified, not enabled |
| 7 | `functions.lib.orders.place_order.orderCartFingerprint` | 1.6% | 0.1% | - | too small to matter (1.6% of the run, 2% needed) |
| 8 | `functions.lib.menu.overrides.normalizeMenuOverrides` | 1.6% | 1.6% | - | too small to matter (1.6% of the run, 2% needed) |

31 more functions from the scan ranked lower.

The original code stays in place: set `FAST_ANYTHING_DISABLE=1` to run it, or `fast-anything disable <id>` to remove the switch.

<sub>Made with [fast-anything](https://github.com/EL4CTEO/fast-anything)</sub>
