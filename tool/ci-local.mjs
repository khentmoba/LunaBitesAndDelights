// Runs the `run:` steps of .github/workflows/pr-checks.yml locally, in the
// same working directories and order, so a local pass means the same checks
// CI runs. Reads the workflow itself, so the two cannot drift.
//
//   npm run ci                         # every job (quiet on pass; writes .ci-local.txt)
//   npm run ci -- --verbose            # stream full stdout/stderr of every step
//   npm run ci -- --job=site,functions # some jobs (does not overwrite .ci-local.txt)
//   npm run ci -- --no-evidence        # skip writing .ci-local.txt
//   npm run ci -- --no-install         # force-skip `npm ci` steps
//   npm run ci -- --install            # force-run `npm ci` steps even if node_modules is current
//   npm run ci -- --setup-only         # ensure node_modules installed in ., app, functions
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = '.github/workflows/pr-checks.yml';

// GitHub runs `run:` with bash; on Windows use Git's bash, not WSL's.
const bash =
  process.platform === 'win32' && existsSync('C:\\Program Files\\Git\\bin\\bash.exe')
    ? 'C:\\Program Files\\Git\\bin\\bash.exe'
    : 'bash';

/** True when <dir>/node_modules/.package-lock.json exists and is at least as new as <dir>/package-lock.json. */
export function isDepsCurrent(dir) {
  const lock = join(root, dir, 'package-lock.json');
  const marker = join(root, dir, 'node_modules', '.package-lock.json');
  if (!existsSync(lock) || !existsSync(marker)) return false;
  try {
    return statSync(marker).mtimeMs >= statSync(lock).mtimeMs - 1000;
  } catch {
    return false;
  }
}

export function ciSummary({ failed, skipped, total }) {
  const executed = total - skipped;
  if (failed) return `${failed} step(s) failed`;
  if (skipped) return `all ${executed} executed step(s) passed; ${skipped} skipped`;
  return 'all steps passed';
}

function ensureRootDeps() {
  if (existsSync(join(root, 'node_modules', 'yaml'))) return;
  console.log('▶ Bootstrapping root node_modules (npm ci)...');
  execFileSync(bash, ['-c', 'npm ci --no-audit --no-fund'], { cwd: root, stdio: 'inherit' });
}

ensureRootDeps();
const { parse } = await import('yaml');

/** Every `run:` step per job, with the directory CI runs it in. */
export function loadSteps(file = join(root, WORKFLOW)) {
  const wf = parse(readFileSync(file, 'utf8'));
  return Object.entries(wf.jobs).map(([job, def]) => ({
    job,
    steps: (def.steps ?? [])
      .filter((s) => s.run)
      .map((s) => ({
        name: s.name ?? s.run.split('\n')[0],
        run: s.run,
        cwd: s['working-directory'] ?? def.defaults?.run?.['working-directory'] ?? '.',
        env: s.env ?? {},
      })),
    setup: (def.steps ?? [])
      .filter((s) => s.uses)
      .map((s) => ({ uses: s.uses.split('@')[0], with: s.with ?? {} })),
  }));
}

/** Env values that are GitHub expressions cannot be resolved locally. */
export function unresolvedEnv(env = {}) {
  return Object.entries(env)
    .filter(([, v]) => typeof v === 'string' && v.includes('${{'))
    .map(([k]) => k);
}

const DEFAULT_STEP_TIMEOUT_MS = 10 * 60 * 1000;

function runStep(cmd, cwd, env = {}, { verbose = false, timeoutMs = DEFAULT_STEP_TIMEOUT_MS } = {}) {
  return new Promise((done) => {
    const tail = [];
    const keep = (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) if (line.trim()) tail.push(line);
      tail.splice(0, Math.max(0, tail.length - 40));
    };
    const stepEnv = { ...process.env, CI: '1' };
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === 'string' && v.includes('${{')) continue;
      stepEnv[k] = String(v);
    }
    const p = spawn(bash, ['-c', cmd], { cwd: join(root, cwd), env: stepEnv });
    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          keep(Buffer.from(`Step timed out after ${Math.round(timeoutMs / 1000)}s`));
          try { p.kill('SIGTERM'); } catch {}
          setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 3000).unref();
        }, timeoutMs)
      : null;
    p.stdout.on('data', (c) => {
      if (verbose) process.stdout.write(c);
      keep(c);
    });
    p.stderr.on('data', (c) => {
      if (verbose) process.stderr.write(c);
      keep(c);
    });
    p.on('close', (code) => {
      if (timer) clearTimeout(timer);
      done({ code: timedOut ? 124 : (code ?? 1), tail });
    });
    p.on('error', (e) => {
      if (timer) clearTimeout(timer);
      done({ code: 1, tail: [String(e)] });
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  const verbose = args.includes('--verbose') || args.includes('-v');
  if (args.includes('--setup-only')) {
    for (const dir of ['.', 'app', 'functions']) {
      if (isDepsCurrent(dir)) {
        console.log(`SKIP  npm ci (${dir}) -- up to date`);
      } else {
        console.log(`▶ npm ci (${dir})`);
        const { code, tail } = await runStep('npm ci --no-audit --no-fund', dir, {}, { verbose });
        if (code !== 0) {
          if (!verbose && tail.length) console.error(tail.join('\n'));
          process.exit(code);
        }
      }
    }
    process.exit(0);
  }

  const only = args.find((a) => a.startsWith('--job='))?.slice(6).split(',');
  const noInstall = args.includes('--no-install');
  const forceInstall = args.includes('--install');
  const strict = args.includes('--strict');
  const timeoutArg = args.find((a) => a.startsWith('--timeout-ms='))?.slice(13);
  const timeoutMs = Number(timeoutArg ?? process.env.CI_STEP_TIMEOUT_MS ?? DEFAULT_STEP_TIMEOUT_MS) || DEFAULT_STEP_TIMEOUT_MS;
  const noEvidence = args.includes('--no-evidence') || Boolean(only);
  const writeEvidence = args.includes('--write-evidence') || !noEvidence;

  const jobs = loadSteps().filter((j) => !only || only.includes(j.job));
  if (only && jobs.length !== only.length) {
    console.error(`Unknown job in --job=${only}. Jobs: ${loadSteps().map((j) => j.job).join(', ')}`);
    process.exit(2);
  }

  const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim()
    ? ' + working tree'
    : '';
  const lines = [`Local run of ${WORKFLOW} at ${head}${dirty}, ${new Date().toISOString()}, node ${process.version}`];
  for (const j of jobs) {
    const want = j.setup.find((s) => s.uses === 'actions/setup-node')?.with['node-version'];
    if (want && !process.version.startsWith(`v${want}.`)) lines.push(`note: ${j.job} runs on node ${want} in CI`);
  }

  let failed = 0;
  let skipped = 0;
  let skippedNonInstall = 0;
  for (const j of jobs) {
    lines.push('', `## ${j.job}`);
    for (const s of j.steps) {
      const isNpmCi = /^npm ci\b/.test(s.run.trim());
      if (isNpmCi && (noInstall || (!forceInstall && isDepsCurrent(s.cwd)))) {
        const reason = noInstall ? '--no-install' : 'up-to-date';
        lines.push(`SKIP  ${s.name} (${s.cwd}) ${reason}`);
        skipped++;
        continue;
      }
      const needsContext = unresolvedEnv(s.env);
      if (needsContext.length) {
        // Running this step locally with empty env would pass vacuously and give
        // false assurance that the real PR gate was checked.
        lines.push(`SKIP  ${s.name} (${s.cwd}) needs PR context: ${needsContext.join(', ')}`);
        console.log(`SKIP  ${j.job} › ${s.name} (${s.cwd}) needs PR context: ${needsContext.join(', ')}`);
        skipped++;
        skippedNonInstall++;
        continue;
      }
      if (verbose) console.log(`\n▶ ${j.job} › ${s.name}  (${s.cwd})`);
      const t0 = Date.now();
      const { code, tail } = await runStep(s.run, s.cwd, s.env, { verbose, timeoutMs });
      const secs = ((Date.now() - t0) / 1000).toFixed(0);
      const status = code === 0 ? 'PASS' : 'FAIL';
      lines.push(`${status}  ${s.name} (${s.cwd}) exit=${code} ${secs}s`);
      console.log(`${status}  ${j.job} › ${s.name} (${s.cwd}) ${secs}s`);
      if (code !== 0) {
        failed++;
        const snippet = tail.slice(-25);
        lines.push(...snippet.map((l) => `      ${l}`));
        if (!verbose && tail.length) {
          console.error(tail.map((l) => `  | ${l}`).join('\n'));
        }
      }
    }
  }
  const total = jobs.reduce((n, j) => n + j.steps.length, 0);
  lines.push('', ciSummary({ failed, skipped, total }));
  if (writeEvidence) {
    const out = join(root, '.ci-local.txt');
    writeFileSync(out, `${lines.join('\n')}\n`);
    console.log(`\n${ciSummary({ failed, skipped, total })} (details in .ci-local.txt)`);
  } else {
    console.log(`\n${ciSummary({ failed, skipped, total })} (skipped writing .ci-local.txt)`);
  }
  process.exit(failed || (strict && skippedNonInstall > 0) ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
