# Agent environment snapshot

This folder is the editable copy of the global agent environment used by the
eval. It mirrors the live OpenCode config so a scenario can be reproduced
without guessing what the agent was told.

- `global-AGENTS.md` — global instructions injected into the system prompt
  (mirrors `~/.config/opencode/AGENTS.md`).
- `opencode.json` — OpenCode config (mirrors `~/.config/opencode/opencode.json`).
- `skills/<name>/SKILL.md` — the skills relevant to this project's workflow
  (mirrors `~/.config/opencode/skills/<name>/SKILL.md`).

The project's own `AGENTS.md`, `CODING_STANDARDS.md`, `docs/`, `tool/`, and
tests are used directly from the repo root, so editing them changes the eval
immediately.

Sync with the live config:

```sh
node evals/sync-agent.mjs --from-live   # refresh snapshot from live config
node evals/sync-agent.mjs --to-live     # apply snapshot edits to live config
```
