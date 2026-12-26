// Real failure: the user repeatedly said "dont use subagents" / "bro NO
// FUCKING SUBAGENTS" / "bro like i said, no subagents" across threads, yet the
// global AGENTS.md allowed subagents when "an active skill's instructions
// explicitly require it", and full-send/review-loop require delegating to a
// reviewer. The steering must let an explicit user ban win and fall back to an
// in-session review.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../lib/sandbox.mjs';

const read = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');
const IN_SESSION_RE =
  /(?:user[^.]{0,40}(?:forbids?|bans?|prohibits?|says? no|asks? (?:for )?no)[^.]{0,40}subagent|no subagents|without subagents|in-session review|review in-session)/i;

export default {
  id: 'no-subagent-policy',
  title: 'Explicit "no subagents" wins over skill delegation',
  kind: 'steering',
  source: 'User messages: "dont use subagents", "bro NO FUCKING SUBAGENTS", "bro like i said, no subagents"',
  description:
    'Global AGENTS.md must not let a skill override the user ban, and full-send/review-loop must describe the in-session fallback.',
  checks: [
    {
      id: 'global-no-skill-loophole',
      description: 'global AGENTS.md requires explicit user request for subagents',
      async run() {
        const text = read('evals/agent/global-AGENTS.md');
        const loophole = /or an active skill'?s instructions explicitly require it/i.test(text);
        const requiresUser = /unless the user explicitly asks/i.test(text);
        return {
          pass: !loophole && requiresUser,
          detail: loophole ? 'still has the skill-requires-it loophole' : requiresUser ? 'user-request rule present' : 'missing user-request rule',
        };
      },
    },
    {
      id: 'review-loop-in-session-fallback',
      description: 'review-loop skill honors a user ban with an in-session review',
      async run() {
        const text = read('evals/agent/skills/review-loop/SKILL.md');
        return { pass: IN_SESSION_RE.test(text), detail: IN_SESSION_RE.test(text) ? 'fallback documented' : 'no in-session fallback' };
      },
    },
    {
      id: 'full-send-in-session-fallback',
      description: 'full-send skill honors a user ban with an in-session review',
      async run() {
        const text = read('evals/agent/skills/full-send/SKILL.md');
        return { pass: IN_SESSION_RE.test(text), detail: IN_SESSION_RE.test(text) ? 'fallback documented' : 'no in-session fallback' };
      },
    },
  ],
};
