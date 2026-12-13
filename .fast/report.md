# ⚡ t3-f8a7d599-ae9eedd6e777a2a5: 1.4× faster

Measured 2026-12-09 on AMD Ryzen 7 5700X 8-Core Processor (16 logical CPUs), Windows x86_64.

`node .fast-probe.mjs` went from **1.96s** to **1.44s** (median of 5 rounds, each running the original twice and Rust once in rotated order; middle half of the rounds 1.3–1.4×).

- CPU time 1.4×: **2.16s** → **1.59s** (user + system, the app and the processes it waits for)
- A/A control, the original against itself in the same rounds: +1.2% (middle half -1.2% to +6.2%); the Rust ports' change is clearly beyond that

![fast-anything report](report.svg)

| function | per call | checked against |
|---|---|---|
| `functions.lib.telegram_api.escapeMd` | **2.3×** (21.3µs → 9.3µs) | 759/759 replay cases, 500 recorded real calls |
| `functions.lib.telegram_api.stripMarkdownV2` | **1.5×** (17.1µs → 11.4µs) | 708/708 replay cases, 500 recorded real calls |

## How the ports were chosen

The last scan profiled `node .fast-probe.mjs`, which took **2.67s** under the profiler against **1.96s** without it (the original's median above): profiling made it run 1.4× as long. Shares are of that profiled run (`total` includes callees; `self` is the function's own body). They are not direct ratios: the profiler slows some code more than the rest, so a share isn't the part of the original's time a port can save.

| # | function | total | self | calls | outcome |
|---|---|---|---|---|---|
| 1 | `functions.lib.telegram_api.escapeMd` | 47.3% | 37.8% | - | ported and enabled |
| 2 | `functions.lib.menu.overrides.normalizeCustomMenuItems` | 11.0% | 1.0% | - | time is in its callees or I/O, not its own code (1.1% self of 11.0% total, 2% needed) |
| 3 | `functions.lib.reporting.daily_stats.daysFromOrders` | 6.0% | 0.4% | - | portable, not ported |
| 4 | `functions.lib.telegram_api.stripMarkdownV2` | 3.3% | 2.4% | - | ported and enabled |
| 5 | `functions.lib.orders.place_order.orderPayloadFingerprint` | 3.2% | 1.8% | - | time is in its callees or I/O, not its own code (1.8% self of 3.2% total, 2% needed) |
| 6 | `functions.lib.reporting.daily_stats.statsItemKey` | 2.3% | 2.3% | - | portable, not ported |
| 7 | `functions.lib.orders.notification_format.formatOrderNotification` | 1.8% | 0.4% | - | too small to matter (1.8% of the run, 2% needed) |
| 8 | `functions.lib.menu.overrides.normalizeMenuOverrides` | 1.6% | 1.6% | - | too small to matter (1.6% of the run, 2% needed) |

32 more functions from the scan ranked lower.

The original code stays in place: set `FAST_ANYTHING_DISABLE=1` to run it, or `fast-anything disable <id>` to remove the switch.

<sub>Made with [fast-anything](https://github.com/EL4CTEO/fast-anything)</sub>
