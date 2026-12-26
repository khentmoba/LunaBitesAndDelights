# Agent environment eval

A small, editable replay suite for the recurring failure points in this
project's agent workflow. Each scenario recreates a real failure from the
project history (PRs, CI runs, retros, session notes) in an isolated sandbox
and scores the current tooling and steering against it.

The eval is intentionally plain Node + git: no test framework, no network, no
subagents. Scenarios live in `evals/scenarios/*.mjs`; edit one file to add or
change a case.

## What is in the environment

- **Project steering and tools:** the repo's `AGENTS.md`,
  `CODING_STANDARDS.md`, `docs/`, `tool/`, tests, and workflows are used
  directly.
- **Global agent environment:** `evals/agent/` holds the editable snapshot of
  the global instructions (`global-AGENTS.md`), OpenCode config
  (`opencode.json`), and the relevant skills (`skills/`). Sync it with
  `node evals/sync-agent.mjs --from-live` or `--to-live`.
- **Sandboxes:** `evals/.sandbox/<id>/` is a throwaway `git clone --shared`
  of the repo with `node_modules` linked in. It never touches the real
  worktree, index, or remotes. `evals/.sandbox/` is gitignored.

## Run

```sh
node evals/run.mjs --list
node evals/run.mjs --all --label baseline     # tool + steering scenarios
node evals/run.mjs --run <id> [--keep]        # one scenario, setup + grade
node evals/run.mjs --prepare <id>             # agent scenario: build sandbox + print task
node evals/run.mjs --grade <id> --label after # grade the prepared sandbox
node evals/run.mjs --compare baseline after
node evals/run.mjs --clean
```

Results are written to `evals/results/<label>.json`. `--compare` prints a
per-scenario before/after table.

## Scenario kinds

- `tool` — deterministic replay against a tool or guard (runs automatically).
- `steering` — checks the effective instructions (`AGENTS.md`, global
  instructions, skills) for a rule that prevents a known failure.
- `agent` — a task prompt the agent runs in a prepared sandbox; the grader
  checks the artifacts. Run `--prepare`, do the task in the sandbox, then
  `--grade`.

## Adding a scenario

Create `evals/scenarios/<id>.mjs` with a default export:

```js
export default {
  id: 'my-case',
  title: 'What failed and what must happen now',
  kind: 'tool',
  source: 'PR #123 / CI run 456 / retro date',
  description: 'One sentence.',
  sandbox: { bareRemote: false }, // optional
  async setup(ctx) {
    // ctx.read/write/rm/commit/git/node/run; ctx.base and ctx.head are SHAs
  },
  checks: [
    {
      id: 'check-id',
      description: 'observable outcome',
      async run(ctx) {
        const res = ctx.node(['tool/check_pr_proof.mjs', '--body-file', 'pr-body.md']);
        return { pass: res.code === 0, detail: res.output.trim() };
      },
    },
  ],
};
```

Keep checks observable (exit codes, files, git refs), not implementation
details. A scenario should fail for the historical reason before the fix and
pass after it.

## Failure cases covered

| Scenario | Real failure | Source |
| --- | --- | --- |
| `sw-cache-local-ci` | Local CI skipped the SW cache-bump guard, so a worker edit without a `CACHE` bump passed locally and failed CI | PR #219 run 49209395674; PR #207 run 49046534744 |
| `sw-cache-deleted-sidecar` | Deleting dead `.json` image sidecars demanded a `CACHE` bump | PR #207 run 49046534744 |
| `gitleaks-local-gap` | Local secret scan passed fake test keys that CI gitleaks flagged | PR #216 run 49182973014; PR #206 run 48947502261; PR #199 run 48754374343; PR #190 run 48405521066 |
| `proof-body-utf16` | PowerShell-captured UTF-16LE PR body failed the proof gate | 2026-12-09 review round 2 |
| `proof-attribution-variants` | Attribution gate missed common AI footers | 2026-11-23 retro item 5 |
| `fresh-worktree-deps` | Partial `app/node_modules` was treated as current (`astro` missing) | PR #217 |
| `publish-evidence-repo-url` | Evidence publisher hardcoded the upstream GitHub URL | AGENTS.md proof flow |
| `timezone-local-ci` | Local CI ran in UTC+8 while CI ran UTC; a PHT-only test passed locally and failed CI | PR #163 |
| `agents-md-lean` | `AGENTS.md` grew past a lean steering budget | User request; 2026-11-18 retro item 9 |
| `no-subagent-policy` | Skills required delegating even when the user said "no subagents" | User messages across threads |
| `ui-pr-proof-flow` | UI change proof flow (evidence doc, published screenshot, valid PR body) | PR #179 proof failure |
