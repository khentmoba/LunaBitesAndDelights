// Agent-environment eval runner.
//
//   node evals/run.mjs --list
//   node evals/run.mjs --all --label baseline        # tool + steering scenarios
//   node evals/run.mjs --run <id> [--keep]           # one scenario, setup + grade
//   node evals/run.mjs --prepare <id>                # agent scenario: build sandbox, print task
//   node evals/run.mjs --grade <id> [--label <name>] # agent scenario: grade the sandbox
//   node evals/run.mjs --compare baseline after
//   node evals/run.mjs --clean
//
// Scenarios live in evals/scenarios/*.mjs and export a default object:
//   { id, title, kind: 'tool' | 'steering' | 'agent', source, description,
//     sandbox?: {...}, prompt?, setup?(ctx), checks: [{ id, description, run(ctx) }] }
// A check returns { pass: boolean, detail?: string }.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  EVALS_ROOT,
  REPO_ROOT,
  RESULTS_ROOT,
  cleanAllSandboxes,
  createSandbox,
  loadSandbox,
  removeSandbox,
  runCmd,
} from './lib/sandbox.mjs';

const SCENARIOS_DIR = join(EVALS_ROOT, 'scenarios');

async function loadScenarios() {
  if (!existsSync(SCENARIOS_DIR)) return [];
  const files = readdirSync(SCENARIOS_DIR).filter((f) => f.endsWith('.mjs')).sort();
  const scenarios = [];
  for (const file of files) {
    const mod = await import(pathToFileURL(join(SCENARIOS_DIR, file)).href);
    const scenario = mod.default;
    if (!scenario?.id) throw new Error(`${file} has no default export with an id`);
    scenarios.push(scenario);
  }
  return scenarios;
}

function findScenario(scenarios, id) {
  const scenario = scenarios.find((s) => s.id === id);
  if (!scenario) {
    console.error(`Unknown scenario "${id}". Known: ${scenarios.map((s) => s.id).join(', ')}`);
    process.exit(2);
  }
  return scenario;
}

async function runChecks(scenario, ctx) {
  const checks = [];
  for (const check of scenario.checks ?? []) {
    let pass = false;
    let detail = '';
    try {
      const res = await check.run(ctx);
      pass = Boolean(res?.pass);
      detail = String(res?.detail ?? '');
    } catch (err) {
      pass = false;
      detail = `threw: ${String(err?.message ?? err)}`;
    }
    checks.push({ id: check.id, description: check.description ?? '', pass, detail });
    console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${check.id}${detail ? ` — ${detail.replace(/\s+/g, ' ').slice(0, 240)}` : ''}`);
  }
  const passed = checks.filter((c) => c.pass).length;
  const total = checks.length;
  return {
    id: scenario.id,
    title: scenario.title,
    kind: scenario.kind ?? 'tool',
    source: scenario.source ?? '',
    passed,
    total,
    score: total ? passed / total : 0,
    checks,
  };
}

function mergeResult(label, result) {
  mkdirSync(RESULTS_ROOT, { recursive: true });
  const file = join(RESULTS_ROOT, `${label}.json`);
  let doc = { label, updatedAt: '', commit: '', scenarios: {}, totals: { passed: 0, total: 0, score: 0 } };
  if (existsSync(file)) {
    try {
      doc = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      // Overwrite a corrupt result file.
    }
  }
  doc.label = label;
  doc.updatedAt = new Date().toISOString();
  doc.commit = runCmd('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT }).stdout.trim();
  doc.scenarios[result.id] = result;
  const all = Object.values(doc.scenarios);
  doc.totals = {
    passed: all.reduce((n, s) => n + s.passed, 0),
    total: all.reduce((n, s) => n + s.total, 0),
    score: 0,
  };
  doc.totals.score = doc.totals.total ? doc.totals.passed / doc.totals.total : 0;
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  return file;
}

function pct(score) {
  return `${Math.round(score * 100)}%`;
}

function compare(labelA, labelB) {
  const read = (label) => {
    const file = join(RESULTS_ROOT, `${label}.json`);
    if (!existsSync(file)) {
      console.error(`Missing results file: ${file}`);
      process.exit(2);
    }
    return JSON.parse(readFileSync(file, 'utf8'));
  };
  const a = read(labelA);
  const b = read(labelB);
  const ids = [...new Set([...Object.keys(a.scenarios), ...Object.keys(b.scenarios)])].sort();
  const width = Math.max(34, ...ids.map((id) => id.length + 2));
  console.log(`${'Scenario'.padEnd(width)} ${labelA.padStart(10)} ${labelB.padStart(10)}  Delta`);
  console.log(`${'-'.repeat(width)} ${'-'.repeat(10)} ${'-'.repeat(10)}  -----`);
  for (const id of ids) {
    const sa = a.scenarios[id];
    const sb = b.scenarios[id];
    const fa = sa ? `${sa.passed}/${sa.total} ${pct(sa.score)}` : '—';
    const fb = sb ? `${sb.passed}/${sb.total} ${pct(sb.score)}` : '—';
    const delta = sa && sb ? `${sb.score - sa.score >= 0 ? '+' : ''}${Math.round((sb.score - sa.score) * 100)}%` : '—';
    console.log(`${id.padEnd(width)} ${fa.padStart(10)} ${fb.padStart(10)}  ${delta}`);
  }
  console.log(`${'-'.repeat(width)} ${'-'.repeat(10)} ${'-'.repeat(10)}  -----`);
  const ta = `${a.totals.passed}/${a.totals.total} ${pct(a.totals.score)}`;
  const tb = `${b.totals.passed}/${b.totals.total} ${pct(b.totals.score)}`;
  const td = `${b.totals.score - a.totals.score >= 0 ? '+' : ''}${Math.round((b.totals.score - a.totals.score) * 100)}%`;
  console.log(`${'TOTAL'.padEnd(width)} ${ta.padStart(10)} ${tb.padStart(10)}  ${td}`);
}

function parseArgs(argv) {
  const opts = { label: null, keep: false, all: false, list: false, clean: false, run: null, prepare: null, grade: null, compare: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') opts.list = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--keep') opts.keep = true;
    else if (a === '--clean') opts.clean = true;
    else if (a === '--run') opts.run = argv[++i];
    else if (a === '--prepare') opts.prepare = argv[++i];
    else if (a === '--grade') opts.grade = argv[++i];
    else if (a === '--label') opts.label = argv[++i];
    else if (a === '--compare') opts.compare = [argv[++i], argv[++i]];
    else if (a === '--help' || a === '-h') {
      console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 14).join('\n'));
      process.exit(0);
    } else {
      console.error(`Unknown option: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.clean) {
    cleanAllSandboxes();
    console.log('Removed evals/.sandbox');
    return;
  }
  if (opts.compare) {
    compare(opts.compare[0], opts.compare[1]);
    return;
  }
  const scenarios = await loadScenarios();
  if (opts.list) {
    for (const s of scenarios) {
      console.log(`${s.id.padEnd(30)} ${String(s.kind ?? 'tool').padEnd(9)} ${s.title}`);
      if (s.source) console.log(`${''.padEnd(30)} source: ${s.source}`);
    }
    return;
  }
  if (opts.prepare) {
    const scenario = findScenario(scenarios, opts.prepare);
    const ctx = createSandbox(scenario.id, scenario.sandbox ?? {});
    await scenario.setup?.(ctx);
    ctx.saveState();
    const prompt = typeof scenario.prompt === 'function' ? scenario.prompt(ctx) : scenario.prompt;
    if (prompt) ctx.write('TASK.md', `${prompt.trim()}\n`);
    console.log(`Prepared sandbox: ${ctx.dir}`);
    console.log(`Base: ${ctx.base}`);
    console.log(`Head: ${ctx.head}`);
    if (prompt) {
      console.log('\n--- TASK ---');
      console.log(prompt.trim());
      console.log('--- END TASK ---');
    }
    console.log(`\nWhen done: node evals/run.mjs --grade ${scenario.id}${opts.label ? ` --label ${opts.label}` : ''}`);
    return;
  }
  if (opts.grade) {
    const scenario = findScenario(scenarios, opts.grade);
    const ctx = loadSandbox(scenario.id);
    console.log(`\n== ${scenario.id}: ${scenario.title}`);
    const result = await runChecks(scenario, ctx);
    console.log(`  score: ${result.passed}/${result.total} (${pct(result.score)})`);
    if (opts.label) console.log(`  wrote ${mergeResult(opts.label, result)}`);
    return;
  }
  if (opts.run) {
    const scenario = findScenario(scenarios, opts.run);
    const ctx = createSandbox(scenario.id, scenario.sandbox ?? {});
    try {
      await scenario.setup?.(ctx);
      console.log(`\n== ${scenario.id}: ${scenario.title}`);
      const result = await runChecks(scenario, ctx);
      console.log(`  score: ${result.passed}/${result.total} (${pct(result.score)})`);
      if (opts.label) console.log(`  wrote ${mergeResult(opts.label, result)}`);
    } finally {
      if (!opts.keep) removeSandbox(scenario.id);
    }
    return;
  }
  if (opts.all) {
    const runnable = scenarios.filter((s) => (s.kind ?? 'tool') !== 'agent');
    const skipped = scenarios.filter((s) => (s.kind ?? 'tool') === 'agent');
    for (const scenario of runnable) {
      const ctx = createSandbox(scenario.id, scenario.sandbox ?? {});
      try {
        await scenario.setup?.(ctx);
        console.log(`\n== ${scenario.id}: ${scenario.title}`);
        const result = await runChecks(scenario, ctx);
        console.log(`  score: ${result.passed}/${result.total} (${pct(result.score)})`);
        if (opts.label) mergeResult(opts.label, result);
      } finally {
        if (!opts.keep) removeSandbox(scenario.id);
      }
    }
    if (skipped.length) {
      console.log(`\nSkipped agent scenarios (prepare + grade manually): ${skipped.map((s) => s.id).join(', ')}`);
    }
    if (opts.label) console.log(`\nWrote ${join(RESULTS_ROOT, `${opts.label}.json`)}`);
    return;
  }
  console.error('Nothing to do. Try --list, --all, --run <id>, --prepare <id>, --grade <id>, or --compare <a> <b>.');
  process.exit(2);
}

await main();
