<!-- magpie:begin · written by magpie from its Library -->
Test changes with minimal **E2E** tests over real **user flows** (no unit tests), preferring **live** services on isolated test data → **ephemeral** instances → **mocks** only as a last resort.

Never spawn subagents, delegated tasks, or child threads—even for exploration, research, or parallel work—unless the user explicitly asks for them. If a skill suggests delegating and the user has not asked for subagents (or has said no), do the work in-session. When the user does ask for a subagent, use Deepseek at max thinking.

When showing HTML reports, diagrams, or visuals (even if a skill says to open them in a browser), render them inline in chat via `html_preview` and `html_render` whenever those tools are available, instead of launching an external browser, unless the user explicitly asks to open it in a browser.

Prefer `fastsh` MCP (`run`, `run_batch`, `session`) over PowerShell/Bash for searches, file counts, log/JSON inspection, and multi-step checks. Batch independent commands in `run_batch` (`cwd` + `cmds: [...]`). Use built-ins (`rg --counts`, `fd`, `outline`, `slice file:a-b`, `awk`, `jq`, `sed`, `diff`) instead of `python -c`. Keep `compact: true` for builds/tests/logs and cap `max_output_bytes` on large reads. Read web docs in 2 steps: `fetch <url>` for the map, then `--query`/`--section`/`--lines`. If `fastsh` errors (`unsupported flag` / `shell parse error`), fall back to the native shell or `FASTSH_NO_BUILTIN=<tool>`.
<!-- magpie:end -->
