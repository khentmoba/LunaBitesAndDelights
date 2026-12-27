// User request: AGENTS.md should be lean — a bit of steer, not a step-by-step
// babysitter. The 2026-11-18 retro also flagged unneeded lines in AGENTS.md.
// Keep a hard word budget and verify the navigation pointers still resolve.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../lib/sandbox.mjs';

const WORD_BUDGET = 180;
const REQUIRED_POINTERS = [
  'PRODUCT.md',
  'DESIGN.md',
  'CODING_STANDARDS.md',
  'docs/ARCHITECTURE.md',
  'docs/DEPLOYMENT_STATE.md',
];

export default {
  id: 'agents-md-lean',
  title: 'AGENTS.md stays lean and its pointers resolve',
  kind: 'steering',
  source: 'User request (lean AGENTS.md); 2026-11-18 retro item 9',
  description: `AGENTS.md must stay under ${WORD_BUDGET} words, keep the five doc pointers, and reference only existing repo paths.`,
  checks: [
    {
      id: 'word-budget',
      description: `AGENTS.md is at most ${WORD_BUDGET} words`,
      async run() {
        const text = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8');
        const words = text.trim().split(/\s+/).filter(Boolean).length;
        return { pass: words <= WORD_BUDGET, detail: `${words} words (budget ${WORD_BUDGET})` };
      },
    },
    {
      id: 'required-pointers',
      description: 'links the five project docs',
      async run() {
        const text = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8');
        const missing = REQUIRED_POINTERS.filter((p) => !text.includes(p));
        return { pass: missing.length === 0, detail: missing.length ? `missing: ${missing.join(', ')}` : 'all present' };
      },
    },
    {
      id: 'markdown-links-resolve',
      description: 'every relative markdown link in AGENTS.md exists',
      async run() {
        const text = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8');
        const links = [...text.matchAll(/\]\(([^)#]+)\)/g)]
          .map((m) => m[1])
          .filter((l) => !/^(?:https?:|t3-context:|#)/.test(l) && l !== 'url' && !l.startsWith('<'));
        const missing = links.filter((l) => !existsSync(join(REPO_ROOT, l)));
        return { pass: missing.length === 0, detail: missing.length ? `missing: ${missing.join(', ')}` : `${links.length} links ok` };
      },
    },
  ],
};
