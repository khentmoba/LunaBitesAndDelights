// Sync the eval's snapshot of the global agent environment with the live
// OpenCode config, or apply snapshot edits back to the live config.
//
//   node evals/sync-agent.mjs --from-live   # live -> evals/agent (default)
//   node evals/sync-agent.mjs --to-live     # evals/agent -> live
//
// The snapshot is what the eval's steering checks read and what a sandbox
// carries as its editable copy of the system prompt, config, and skills.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EVALS_ROOT = dirname(fileURLToPath(import.meta.url));
const AGENT_DIR = join(EVALS_ROOT, 'agent');
const LIVE_DIR = join(homedir(), '.config', 'opencode');
const SKILLS = [
  'babysit-pr',
  'blast-radius',
  'diagnosing-bugs',
  'file-pr',
  'full-send',
  'impeccable',
  'no-comments',
  'pr-template',
  'review-loop',
  'unslop',
];

const toLive = process.argv.includes('--to-live');
const fromLive = !toLive;

function copy(src, dst, label) {
  if (!existsSync(src)) {
    console.error(`missing ${label}: ${src}`);
    process.exitCode = 1;
    return;
  }
  mkdirSync(dirname(dst), { recursive: true });
  const before = existsSync(dst) ? readFileSync(dst, 'utf8') : null;
  const after = readFileSync(src, 'utf8');
  if (before !== after) {
    writeFileSync(dst, after);
    console.log(`updated ${label}`);
  }
}

const pairs = [
  [join(LIVE_DIR, 'AGENTS.md'), join(AGENT_DIR, 'global-AGENTS.md'), 'global AGENTS.md'],
  [join(LIVE_DIR, 'opencode.json'), join(AGENT_DIR, 'opencode.json'), 'opencode.json'],
  ...SKILLS.map((name) => [
    join(LIVE_DIR, 'skills', name, 'SKILL.md'),
    join(AGENT_DIR, 'skills', name, 'SKILL.md'),
    `skill ${name}`,
  ]),
];

for (const [live, snapshot, label] of pairs) {
  if (fromLive) copy(live, snapshot, label);
  else copy(snapshot, live, label);
}
console.log(fromLive ? 'Synced live -> evals/agent' : 'Synced evals/agent -> live');
