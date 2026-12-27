// Runs the `run:` steps of .github/workflows/pr-checks.yml locally, in the
// same working directories and order, so a local pass means the same checks
// CI runs. Reads the workflow itself, so the two cannot drift.
//
//   npm run ci                         # every job (parallel lanes; writes .ci-local.txt)
//   npm run ci -- --fast               # skip network-bound outdated/audit steps (no .ci-local.txt)
//   npm run ci -- --verbose            # stream full stdout/stderr of every step
//   npm run ci -- --job=site,functions # some jobs (does not overwrite .ci-local.txt)
//   npm run ci -- --no-evidence        # skip writing .ci-local.txt
//   npm run ci -- --no-install         # force-skip `npm ci` steps
//   npm run ci -- --install            # force-run `npm ci` steps even if node_modules is current
//   npm run ci -- --setup-only         # ensure node_modules installed in ., app, functions (in parallel)
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyNodeModules } from './verify-node-modules.mjs';
import { decodeBodyBuffer } from './check_pr_proof.mjs';
import { appEmuNeedsBuild, functionsNeedBuild } from './e2e.mjs';

const require = createRequire(import.meta.url);

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = '.github/workflows/pr-checks.yml';

// GitHub runs `run:` with bash; on Windows use Git's bash, not WSL's.
const bash =
  process.platform === 'win32' && existsSync('C:\\Program Files\\Git\\bin\\bash.exe')
    ? 'C:\\Program Files\\Git\\bin\\bash.exe'
    : 'bash';

const REQUIRED_MARKER_PACKAGES = {
  '.': ['yaml', 'jsdom'],
  app: ['astro', 'eslint'],
  functions: ['firebase-admin', 'typescript', 'eslint'],
};

// The package directory can exist while the install is incomplete (PR #217:
// `astro` directory present, `.bin/astro` shim missing -> `astro: not
// recognized`). Check the binaries the scripts actually invoke.
const REQUIRED_MARKER_BINS = {
  app: ['astro', 'eslint'],
  functions: ['tsc', 'eslint'],
};

/** True when <dir>/node_modules is a symlink/junction (sandbox or shared install). */
export function isLinkedNodeModules(dir, rootDir = root) {
  try {
    return lstatSync(join(rootDir, dir, 'node_modules')).isSymbolicLink();
  } catch {
    return false;
  }
}

/** True when <dir>/node_modules/.package-lock.json exists and is at least as new as <dir>/package-lock.json. */
export function isDepsCurrent(dir, rootDir = root) {
  // A verified cache marker is content-based proof (lockfile hash + runtime +
  // required packages), so a cache-restored tree with older mtimes still counts.
  if (verifyNodeModules(dir, { root: rootDir }).ok) return true;
  const lock = join(rootDir, dir, 'package-lock.json');
  const marker = join(rootDir, dir, 'node_modules', '.package-lock.json');
  if (!existsSync(lock) || !existsSync(marker)) return false;
  // The mtime marker alone is not proof the install completed: an
  // interrupted `npm ci` (AV lock / ENOTEMPTY on Windows) can leave the
  // marker behind while packages like `jsdom` are missing, and the next
  // step then fails with a misleading ERR_MODULE_NOT_FOUND cascade.
  // Verify the marker packages and binaries this repo's tooling actually uses.
  for (const pkg of REQUIRED_MARKER_PACKAGES[dir] ?? []) {
    if (!existsSync(join(rootDir, dir, 'node_modules', pkg))) return false;
  }
  for (const bin of REQUIRED_MARKER_BINS[dir] ?? []) {
    const base = join(rootDir, dir, 'node_modules', '.bin', bin);
    if (!existsSync(base) && !existsSync(`${base}.cmd`)) return false;
  }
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

/** Prominent banner for an exit-0 run that skipped non-install steps
 * (audit L6): a local pass must not read as a full gate when steps never
 * ran. PR-context steps (GitHub-expression env) and `--fast` skips count;
 * install skips (deps already current) do not. */
export function ciSkipBanner({ skippedNonInstall }) {
  return skippedNonInstall > 0
    ? `⚠ NOT A FULL GATE — ${skippedNonInstall} step(s) skipped (PR-context / --fast); GitHub PR checks are authoritative. Re-run with --strict to fail on skips.`
    : null;
}

const DEFAULT_STEP_TIMEOUT_MS = 10 * 60 * 1000;

/** One retry after a short pause for the next `npm ci` attempt. On Windows,
 * AV/indexer file locks make a single `npm ci` step fail intermittently with
 * ENOTEMPTY (`rmdir ... node_modules\<pkg>`); retrying once after the lock
 * window passes is enough to separate a transient lock from a real failure.
 * Applies to every `npm ci` step, including the parallel `--setup-only` and
 * root-bootstrap installs; Linux CI is unaffected (unaffected by the locks). */
export const NPM_CI_RETRY_ATTEMPTS = 2;
export const NPM_CI_RETRY_DELAY_MS = 3000;

/** True for `npm ci` steps (the workflow's install steps, including any
 * `--prefix` / extra-flag variants). */
function isNpmCiStep(step) {
  return /^npm ci\b/.test((step.run ?? '').trim());
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs an `npm ci` command, retrying once after a pause on failure. The
 * retry only fires for `npm ci` steps; any other step runs exactly once.
 * A second failure surfaces the second attempt's exit code and tail. */
async function runNpmCiWithRetry(stepLike, cwd, env, opts) {
  const cmd = typeof stepLike === 'string' ? stepLike : stepLike.run;
  let result = await runStep(cmd, cwd, env, opts);
  for (let attempt = 1; attempt < NPM_CI_RETRY_ATTEMPTS && result.code !== 0; attempt++) {
    await wait(NPM_CI_RETRY_DELAY_MS);
    result = await runStep(cmd, cwd, env, opts);
  }
  return result;
}

/** The emulator-backed e2e step legitimately runs longer on a slow local
 * machine (CI gives that job 45 minutes); killing it at 10 minutes made
 * local evidence contradict CI. Only the e2e step gets the longer budget. */
export const E2E_STEP_TIMEOUT_MS = 45 * 60 * 1000;

/** Timeout for one step: an explicitly configured fallback (CLI/env other
 * than the 10-minute default) always wins; otherwise the e2e step gets its
 * own longer budget. `--timeout-ms=0` (no timeout) is never lowered. */
export function stepTimeoutMs(step, fallbackMs, { explicit = false } = {}) {
  if (explicit) return fallbackMs;
  // Suffixed-invocation regression (2026-12-12 audit): `npm run e2e --
  // order` must keep the long budget instead of falling back to the
  // 10-minute default and being killed locally while CI passes. The
  // terminator must be whitespace/end/separator — NOT a word boundary,
  // which would also match `npm run e2e:staff` (single-suite steps keep
  // the default budget by design).
  return /^\s*npm\s+run\s+e2e(?:\s|$|[;&|])/.test(step.run ?? '') ? Math.max(fallbackMs, E2E_STEP_TIMEOUT_MS) : fallbackMs;
}

/** True for slow network-bound steps skipped during `npm run ci -- --fast`. */
export function isFastSkippedStep(step) {
  return /^\s*npm\s+(?:outdated|audit)\b/.test(step.run ?? '');
}

/** A step whose commands assume a Linux runner; Git Bash on Windows and macOS
 * shells cannot run the Linux gitleaks binary the CI step downloads. */
export function isLinuxOnlyStep(step) {
  return /(curl[^|]*github\.com\/gitleaks|gitleaks-bin\/gitleaks)/.test(step.run ?? '');
}

/**
 * Runs the bounded local secret-scan fallback (tool/local-secret-scan.mjs)
 * in place of the CI-only gitleaks step on non-Linux runners. The fallback
 * is a high-precision tripwire over the working-tree diff (the exact lines
 * a push would ship); full-history gitleaks with .gitleaks.toml still runs
 * in PR CI and remains the authority. Returns `{ code, tail }` like runStep
 * so the caller's PASS/FAIL + job-stop handling is identical to a real step.
 */
export async function runLocalSecretScanFallback(verbose = false) {
  const node = process.execPath;
  return new Promise((done) => {
    const tail = [];
    const keep = (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) if (line.trim()) tail.push(line);
      tail.splice(0, Math.max(0, tail.length - 40));
    };
    let p;
    try {
      p = spawn(node, [join(root, 'tool', 'local-secret-scan.mjs')], {
        cwd: root,
        // Inherit PATH etc. so `git` resolves exactly as it would for the
        // surrounding local run (which already depends on it above).
        env: process.env,
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (e) {
      done({ code: 1, tail: [String(e)] });
      return;
    }
    const timer = setTimeout(() => {
      keep(Buffer.from('Local secret scan timed out after 120s'));
      killTree(p);
    }, 120_000);
    p.stdout?.on('data', (c) => { if (verbose) process.stdout.write(c); keep(c); });
    p.stderr?.on('data', (c) => { if (verbose) process.stderr.write(c); keep(c); });
    p.on('close', (code) => {
      clearTimeout(timer);
      done({ code: code ?? 1, tail });
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      done({ code: 1, tail: [String(e)] });
    });
  });
}

async function ensureRootDeps() {
  if (isDepsCurrent('.')) return;
  if (isLinkedNodeModules('.')) {
    console.error(
      'Refusing to run npm ci: ./node_modules is a symlink/junction (sandbox or shared install). Install in the target checkout or remove the link.',
    );
    process.exit(1);
  }
  console.log('▶ Bootstrapping root node_modules (npm ci)...');
  // Through runStep (per-step timeout + tree kill) instead of an unbounded
  // execFileSync: a stalled registry/network would otherwise hang the whole
  // local CI run with no failure message.
  const { code, tail } = await runNpmCiWithRetry('npm ci --prefer-offline --no-audit --no-fund', '.', {}, {});
  if (code !== 0) {
    if (tail.length) console.error(tail.join('\n'));
    process.exit(code);
  }
}

const KNOWN_FLAGS = new Set([
  '--verbose', '-v', '--setup-only', '--no-install', '--install', '--strict',
  '--fast', '--serial', '--no-evidence', '--write-evidence', '--help', '-h', '--job',
]);
const KNOWN_PREFIXES = ['--job=', '--timeout-ms='];

function parseCliArgs(argv) {
  const unknown = argv.filter(
    (a) => a.startsWith('-') && !KNOWN_FLAGS.has(a) && !KNOWN_PREFIXES.some((p) => a.startsWith(p)),
  );
  if (unknown.length) {
    console.error(`Unknown option(s): ${unknown.join(', ')}`);
    console.error('Run `node tool/ci-local.mjs --help` for usage.');
    process.exit(2);
  }
  const jobArg = argv.find((a) => a.startsWith('--job='))?.slice(6)
    ?? (argv.includes('--job') ? argv[argv.indexOf('--job') + 1] : undefined);
  return { args: argv, job: jobArg };
}

function printHelp() {
  console.log(`Usage: node tool/ci-local.mjs [options]

  --job=<name[,name]>  run only the named job(s) from ${WORKFLOW}
  --setup-only         install dependencies for the root, app/ and functions/
  --no-install         skip every npm ci step
  --install            force npm ci even when node_modules looks current
  --strict             treat skipped steps as failures
  --timeout-ms=<ms>    per-step timeout (default ${DEFAULT_STEP_TIMEOUT_MS})
  --no-evidence        do not write .ci-local.txt
  --write-evidence     write .ci-local.txt (default)
  --verbose, -v        stream step output
  --help, -h           show this help

PR-context steps (SW cache-bump guard, proof check) resolve BASE_SHA/HEAD_SHA
from the local branch. The proof check reads PR_BODY_FILE or ./pr-body.md when
present; otherwise it is skipped and reported as needing PR context.`);
}

/** Every `run:` step per job, with the directory CI runs it in. */
export function loadSteps(file = join(root, WORKFLOW)) {
  const { parse } = require('yaml');
  const wf = parse(readFileSync(file, 'utf8'));
  return Object.entries(wf.jobs).map(([job, def]) => ({
    job,
    steps: (def.steps ?? [])
      .filter((s) => s.run)
      .map((s) => ({
        name: s.name ?? s.run.split('\n')[0],
        run: s.run,
        if: s.if ?? null,
        cwd: s['working-directory'] ?? def.defaults?.run?.['working-directory'] ?? '.',
        env: s.env ?? {},
      })),
    setup: (def.steps ?? [])
      .filter((s) => s.uses)
      .map((s) => ({ id: s.id ?? null, uses: s.uses.split('@')[0], with: s.with ?? {} })),
  }));
}

/** Env values that are GitHub expressions cannot be resolved locally. */
export function unresolvedEnv(env = {}) {
  return Object.entries(env)
    .filter(([, v]) => typeof v === 'string' && v.includes('${{'))
    .map(([k]) => k);
}

/**
 * Local stand-in for the PR context GitHub injects. The SW cache-bump guard
 * and proof check used to be skipped locally as "needs PR context", so a
 * missing CACHE bump or proof passed `npm run ci` and failed CI (PR #219,
 * PR #179). Resolve the git range from the local branch; PR_BODY comes from
 * PR_BODY_FILE or pr-body.md when present, otherwise the proof step stays
 * honestly skipped.
 */
export function localPrContext() {
  const gitOut = (args) => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return '';
    }
  };
  const head = gitOut(['rev-parse', 'HEAD']);
  let base = gitOut(['merge-base', 'origin/main', 'HEAD']);
  if (!base) base = gitOut(['merge-base', 'main', 'HEAD']);
  if (!base) base = gitOut(['rev-parse', 'HEAD~1']);
  const dirty = gitOut(['status', '--porcelain']) !== '';
  const changed = new Set();
  if (base) {
    const range = dirty ? base : `${base}...${head}`;
    for (const line of gitOut(['diff', '--name-only', range]).split(/\r?\n/)) {
      if (line.trim()) changed.add(line.trim());
    }
  }
  if (dirty) {
    for (const args of [
      ['diff', '--name-only'],
      ['diff', '--cached', '--name-only'],
      ['ls-files', '--others', '--exclude-standard'],
    ]) {
      for (const line of gitOut(args).split(/\r?\n/)) {
        if (line.trim()) changed.add(line.trim());
      }
    }
  }
  let prBody;
  const bodyFile = process.env.PR_BODY_FILE || (existsSync(join(root, 'pr-body.md')) ? join(root, 'pr-body.md') : '');
  if (bodyFile && existsSync(bodyFile)) {
    try {
      prBody = decodeBodyBuffer(readFileSync(bodyFile));
    } catch {
      // Leave PR_BODY unresolved; the proof step stays skipped.
    }
  }
  return { base, head: dirty ? 'WORKTREE' : head, changed: [...changed].sort(), dirty, prBody };
}

/** Resolve GitHub-expression step env from local context; report what is still missing. */
export function resolveStepEnv(env = {}, context = {}) {
  const resolved = {};
  const unresolved = [];
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string' || !v.includes('${{')) {
      resolved[k] = v;
      continue;
    }
    if (k === 'BASE_SHA' && context.base) resolved[k] = context.base;
    else if (k === 'HEAD_SHA' && context.head) resolved[k] = context.head;
    else if (k === 'PR_BODY' && typeof context.prBody === 'string') resolved[k] = context.prBody;
    else unresolved.push(k);
  }
  return { env: resolved, unresolved };
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch {}
  }
  setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }, 3000).unref();
}

function runStep(cmd, cwd, env = {}, { verbose = false, timeoutMs = DEFAULT_STEP_TIMEOUT_MS } = {}) {
  return new Promise((done) => {
    const tail = [];
    const keep = (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) if (line.trim()) tail.push(line);
      tail.splice(0, Math.max(0, tail.length - 40));
    };
    // GitHub Actions runs in UTC; inherit the developer's local TZ and a
    // PHT-only test passes locally then fails CI (PR #163).
    const stepEnv = { ...process.env, CI: '1', TZ: 'UTC' };
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === 'string' && v.includes('${{')) continue;
      stepEnv[k] = String(v);
    }
    const p = spawn(bash, ['-c', cmd], {
      cwd: join(root, cwd),
      env: stepEnv,
      // A process group lets the timeout kill the whole tree, not just bash.
      detached: process.platform !== 'win32',
    });
    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          keep(Buffer.from(`Step timed out after ${Math.round(timeoutMs / 1000)}s`));
          killTree(p);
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

/** True when an emulator step failed because an ephemeral port was claimed concurrently. */
export function isEmulatorPortRace(text) {
  return /EADDRINUSE|address already in use|port\s+\d+.*(?:in use|already)|Could not start (?:Firestore|Functions|Auth) Emulator|failed to bind|listen EADDRINUSE/i.test(String(text ?? ''));
}

/** Runs a step, retrying emulator steps once when a concurrent run grabbed their port. */
async function runStepWithPortRetry(step, opts) {
  const isEmulator = /emulators:exec/.test(step.run ?? '');
  let res = await runStep(step.run, step.cwd, step.env, opts);
  if (isEmulator && res.code !== 0 && isEmulatorPortRace(res.tail.join('\n'))) {
    await new Promise((r) => setTimeout(r, 500));
    res = await runStep(step.run, step.cwd, step.env, opts);
  }
  return res;
}

async function runJob(j, { noInstall, forceInstall, fast, verbose, timeoutMs, timeoutExplicit = false, installLocks, context }) {
  const jobLines = ['', `## ${j.job}`];
  let failed = 0;
  let skipped = 0;
  let skippedNonInstall = 0;

  for (const s of j.steps) {
    const isNpmCi = isNpmCiStep(s);
    if (isNpmCi) {
      if (noInstall || (!forceInstall && isDepsCurrent(s.cwd))) {
        const reason = noInstall ? '--no-install' : 'up-to-date';
        jobLines.push(`SKIP  ${s.name} (${s.cwd}) ${reason}`);
        skipped++;
        continue;
      }
      if (isLinkedNodeModules(s.cwd)) {
        jobLines.push(`FAIL  ${s.name} (${s.cwd}) node_modules is a symlink/junction; refusing to run npm ci (would delete the target)`);
        console.log(`FAIL  ${j.job} › ${s.name} (${s.cwd}) linked node_modules; refusing npm ci`);
        failed++;
        break;
      }
      if (installLocks.has(s.cwd)) {
        // Another parallel lane is already running `npm ci` in this directory;
        // wait for it to finish instead of mutating node_modules concurrently.
        await installLocks.get(s.cwd);
        jobLines.push(`SKIP  ${s.name} (${s.cwd}) installed by parallel lane`);
        skipped++;
        continue;
      }
    }
    if (fast && isFastSkippedStep(s)) {
      jobLines.push(`SKIP  ${s.name} (${s.cwd}) --fast`);
      console.log(`SKIP  ${j.job} › ${s.name} (${s.cwd}) --fast`);
      skipped++;
      skippedNonInstall++;
      continue;
    }
    if (process.platform !== 'linux' && isLinuxOnlyStep(s)) {
      // Git Bash (Windows) and macOS shells cannot execute the Linux x64
      // gitleaks binary downloaded by this step; CI (ubuntu-latest) runs it
      // for real. Never fake-pass it: run the bounded local fallback scan
      // (tool/local-secret-scan.mjs) instead, which fails the job the same
      // way a gitleaks finding would. Full-history gitleaks stays CI-only.
      const t0 = Date.now();
      const { code, tail } = await runLocalSecretScanFallback(verbose);
      const secs = ((Date.now() - t0) / 1000).toFixed(0);
      const status = code === 0 ? 'PASS' : 'FAIL';
      jobLines.push(`${status}  ${s.name} (${s.cwd}) exit=${code} ${secs}s [local fallback: tool/local-secret-scan.mjs; full gitleaks runs in CI]`);
      console.log(`${status}  ${j.job} › ${s.name} (${s.cwd}) ${secs}s [local fallback]`);
      if (code !== 0) {
        failed++;
        const snippet = tail.slice(-25);
        jobLines.push(...snippet.map((l) => `      ${l}`));
        if (!verbose && tail.length) {
          console.error(tail.map((l) => `  | ${l}`).join('\n'));
        }
        jobLines.push(`STOP  ${s.name} failed; remaining steps in this job skipped`);
        break;
      }
      continue;
    }
    const resolved = resolveStepEnv(s.env, context);
    const needsContext = resolved.unresolved;
    if (needsContext.length) {
      // Running this step locally with empty env would pass vacuously and give
      // false assurance that the real PR gate was checked.
      jobLines.push(`SKIP  ${s.name} (${s.cwd}) needs PR context: ${needsContext.join(', ')}`);
      console.log(`SKIP  ${j.job} › ${s.name} (${s.cwd}) needs PR context: ${needsContext.join(', ')}`);
      skipped++;
      skippedNonInstall++;
      continue;
    }
    if (verbose) console.log(`\n▶ ${j.job} › ${s.name}  (${s.cwd})`);
    const t0 = Date.now();
    const stepOpts = { verbose, timeoutMs: stepTimeoutMs(s, timeoutMs, { explicit: timeoutExplicit }) };
    const stepPromise = isNpmCi
      ? runNpmCiWithRetry(s.run, s.cwd, resolved.env, stepOpts)
      : runStepWithPortRetry({ ...s, env: resolved.env }, stepOpts);
    if (isNpmCi) installLocks.set(s.cwd, stepPromise);
    const { code, tail } = await stepPromise;
    const secs = ((Date.now() - t0) / 1000).toFixed(0);
    const status = code === 0 ? 'PASS' : 'FAIL';
    jobLines.push(`${status}  ${s.name} (${s.cwd}) exit=${code} ${secs}s`);
    console.log(`${status}  ${j.job} › ${s.name} (${s.cwd}) ${secs}s`);
    if (code !== 0) {
      failed++;
      const snippet = tail.slice(-25);
      jobLines.push(...snippet.map((l) => `      ${l}`));
      if (!verbose && tail.length) {
        console.error(tail.map((l) => `  | ${l}`).join('\n'));
      }
      // Stop this job at the first failure, like GitHub Actions: continuing
      // buries the root cause under cascading dependent-step failures
      // (e.g. a broken `npm ci` followed by `Cannot find package 'jsdom'`).
      jobLines.push(`STOP  ${s.name} failed; remaining steps in this job skipped`);
      break;
    }
  }
  return { job: j.job, lines: jobLines, failed, skipped, skippedNonInstall };
}

// Steps that can run concurrently within a job. npm ci steps always run in
// wave 0; waves are ordered so later steps see earlier outputs (e.g. the
// storefront build before storefront tests).
const PARALLEL_WAVES = {
  site: [
    ['Secret scan (gitleaks)', 'Service-worker cache bump guard', 'Verify cached site dependencies'],
    ['Record site dependency cache markers'],
    ['Astro type check', 'Lint (promise checks)', 'Fail on high/critical runtime vulnerabilities'],
    ['Build the storefront'],
    ['Storefront tests', 'Verify PR proof and attribution'],
  ],
  functions: [
    ['Verify cached functions dependencies'],
    ['Record functions dependency cache marker'],
    ['TypeScript build'],
    ['Lint (promise checks)', 'Unit tests', 'Fail on high/critical runtime vulnerabilities'],
  ],
  rules: [
    ['Verify cached rules dependencies'],
    ['Record rules dependency cache markers'],
    ['Emulator rules + derived views tests (one emulator boot)'],
  ],
  e2e: [
    ['Ensure Chrome for the parity suites', 'Verify cached e2e dependencies'],
    ['Record e2e dependency cache markers'],
    ['E2E order + staff + fees + nav flows (emulator, real Chrome)'],
  ],
};

/** Groups a job's steps into dependency-safe parallel waves. */
export function buildWaves(j) {
  const spec = PARALLEL_WAVES[j.job] ?? [];
  const waveOf = new Map();
  spec.forEach((names, idx) => names.forEach((n) => waveOf.set(n, idx + 1)));
  const waves = [[]];
  for (const s of j.steps) if (isNpmCiStep(s)) waves[0].push(s);
  let nextWave = spec.length + 1;
  for (const s of j.steps) {
    if (isNpmCiStep(s)) continue;
    const idx = waveOf.get(s.name) ?? nextWave++;
    (waves[idx] ??= []).push(s);
  }
  return waves.filter((w) => w.length);
}

async function prepareInstalls(jobs, { noInstall, forceInstall, verbose, timeoutMs }) {
  const dirs = [...new Set(jobs.flatMap((j) => j.steps.filter(isNpmCiStep).map((s) => s.cwd)))];
  const installs = new Map();
  await Promise.all(dirs.map(async (dir) => {
    if (noInstall) {
      installs.set(dir, { skipped: true, reason: '--no-install' });
      return;
    }
    if (!forceInstall && isDepsCurrent(dir)) {
      installs.set(dir, { skipped: true, reason: 'up-to-date' });
      return;
    }
    if (isLinkedNodeModules(dir)) {
      installs.set(dir, {
        skipped: false,
        code: 1,
        tail: [`${dir}/node_modules is a symlink/junction; refusing to run npm ci (would delete the target)`],
        secs: '0',
      });
      return;
    }
    const t0 = Date.now();
    const res = await runNpmCiWithRetry('npm ci --prefer-offline --no-audit --no-fund', dir, {}, { verbose, timeoutMs });
    installs.set(dir, { skipped: false, code: res.code, tail: res.tail, secs: ((Date.now() - t0) / 1000).toFixed(0) });
  }));
  return installs;
}

async function preparePrebuilds(jobs, { verbose, timeoutMs, timeoutExplicit }) {
  const selected = new Set(jobs.map((j) => j.job));
  const fnJob = jobs.find((j) => j.job === 'functions');
  const fnBuildStep = fnJob?.steps.find((s) => s.name === 'TypeScript build');
  const shared = { functionsBuild: null, appEmuBuild: null };
  const tasks = [];
  if (selected.has('functions') || selected.has('rules') || selected.has('e2e')) {
    if (fnJob && fnBuildStep) {
      tasks.push((async () => {
        const t0 = Date.now();
        const res = await runStep(fnBuildStep.run, fnBuildStep.cwd, fnBuildStep.env, {
          verbose,
          timeoutMs: stepTimeoutMs(fnBuildStep, timeoutMs, { explicit: timeoutExplicit }),
        });
        shared.functionsBuild = { ...res, secs: ((Date.now() - t0) / 1000).toFixed(0) };
      })());
    } else if (functionsNeedBuild()) {
      tasks.push((async () => {
        const t0 = Date.now();
        const res = await runStep('npm run build', 'functions', {}, { verbose, timeoutMs });
        shared.functionsBuild = { ...res, secs: ((Date.now() - t0) / 1000).toFixed(0) };
      })());
    }
  }
  if (selected.has('e2e') && appEmuNeedsBuild()) {
    tasks.push((async () => {
      const t0 = Date.now();
      const res = await runStep('npm --prefix app run build', '.', {
        PUBLIC_FIREBASE_EMULATORS: '1',
        LUNA_APP_OUT_DIR: join(root, 'build', 'app-emu'),
      }, { verbose, timeoutMs });
      shared.appEmuBuild = { ...res, secs: ((Date.now() - t0) / 1000).toFixed(0) };
    })());
  }
  await Promise.all(tasks);
  return shared;
}

export function prebuildFailureForStep(j, s, shared) {
  const e2eStep = j.job === 'e2e' && s.name === 'E2E order + staff + fees + nav flows (emulator, real Chrome)';
  const derivedStep = j.job === 'rules' && (
    s.name === 'Emulator rules + derived views tests (one emulator boot)' ||
    s.name === 'Derived views tests (Functions + Firestore emulators)'
  );
  if ((e2eStep || derivedStep) && shared.functionsBuild && shared.functionsBuild.code !== 0) {
    return { label: 'functions build', result: shared.functionsBuild };
  }
  if (e2eStep && shared.appEmuBuild && shared.appEmuBuild.code !== 0) {
    return { label: 'emulator storefront build', result: shared.appEmuBuild };
  }
  return null;
}

async function runJobParallel(j, { fast, verbose, timeoutMs, timeoutExplicit, context }, shared) {
  const jobLines = ['', `## ${j.job}`];
  let failed = 0;
  let skipped = 0;
  let skippedNonInstall = 0;

  const record = (step, { code, tail = [], secs = '0', extra = '', consoleExtra = '', skipped: sk = 0, skippedNon = 0, linesOverride = null, consoleOverride = null }) => {
    const status = code === 0 ? 'PASS' : 'FAIL';
    const lines = linesOverride ?? [`${status}  ${step.name} (${step.cwd}) exit=${code} ${secs}s${extra}`];
    const consoleLines = consoleOverride ?? [`${status}  ${j.job} › ${step.name} (${step.cwd}) ${secs}s${consoleExtra}`];
    let fail = 0;
    if (code !== 0) {
      fail = 1;
      const snippet = tail.slice(-25);
      lines.push(...snippet.map((l) => `      ${l}`));
      if (!verbose && tail.length) console.error(tail.map((l) => `  | ${l}`).join('\n'));
    }
    return { step, lines, console: consoleLines, failed: fail, skipped: sk, skippedNonInstall: skippedNon };
  };

  for (const wave of buildWaves(j)) {
    const results = await Promise.all(wave.map(async (s) => {
      if (isNpmCiStep(s)) {
        const inst = shared.installs.get(s.cwd);
        if (!inst) return record(s, { code: 1, tail: [`No install result for ${s.cwd}`] });
        if (inst.skipped) {
          return record(s, {
            code: 0,
            linesOverride: [`SKIP  ${s.name} (${s.cwd}) ${inst.reason}`],
            consoleOverride: [`SKIP  ${j.job} › ${s.name} (${s.cwd}) ${inst.reason}`],
            skipped: 1,
          });
        }
        return record(s, { code: inst.code, tail: inst.tail, secs: inst.secs });
      }
      if (j.job === 'functions' && s.name === 'TypeScript build' && shared.functionsBuild) {
        const b = shared.functionsBuild;
        return record(s, { code: b.code, tail: b.tail, secs: b.secs });
      }
      const prebuildFailure = prebuildFailureForStep(j, s, shared);
      if (prebuildFailure) {
        return record(s, {
          code: 1,
          tail: [
            `${prebuildFailure.label} failed; skipping ${s.name} to avoid a concurrent rebuild`,
            ...(prebuildFailure.result.tail ?? []),
          ],
          secs: '0',
        });
      }
      if (fast && isFastSkippedStep(s)) {
        return record(s, {
          code: 0,
          linesOverride: [`SKIP  ${s.name} (${s.cwd}) --fast`],
          consoleOverride: [`SKIP  ${j.job} › ${s.name} (${s.cwd}) --fast`],
          skipped: 1,
          skippedNon: 1,
        });
      }
      if (process.platform !== 'linux' && isLinuxOnlyStep(s)) {
        const t0 = Date.now();
        const { code, tail } = await runLocalSecretScanFallback(verbose);
        const secs = ((Date.now() - t0) / 1000).toFixed(0);
        return record(s, {
          code,
          tail,
          secs,
          extra: ' [local fallback: tool/local-secret-scan.mjs; full gitleaks runs in CI]',
          consoleExtra: ' [local fallback]',
        });
      }
      const resolved = resolveStepEnv(s.env, context);
      const needsContext = resolved.unresolved;
      if (needsContext.length) {
        return record(s, {
          code: 0,
          linesOverride: [`SKIP  ${s.name} (${s.cwd}) needs PR context: ${needsContext.join(', ')}`],
          consoleOverride: [`SKIP  ${j.job} › ${s.name} (${s.cwd}) needs PR context: ${needsContext.join(', ')}`],
          skipped: 1,
          skippedNon: 1,
        });
      }
      const t0 = Date.now();
      const { code, tail } = await runStepWithPortRetry({ ...s, env: resolved.env }, {
        verbose,
        timeoutMs: stepTimeoutMs(s, timeoutMs, { explicit: timeoutExplicit }),
      });
      const secs = ((Date.now() - t0) / 1000).toFixed(0);
      return record(s, { code, tail, secs });
    }));
    for (const r of results) {
      jobLines.push(...r.lines);
      for (const c of r.console) console.log(c);
      failed += r.failed;
      skipped += r.skipped;
      skippedNonInstall += r.skippedNonInstall;
    }
    if (failed) {
      const firstFail = results.find((r) => r.failed > 0)?.step;
      jobLines.push(`STOP  ${firstFail?.name ?? 'step'} failed; remaining steps in this job skipped`);
      break;
    }
  }
  return { job: j.job, lines: jobLines, failed, skipped, skippedNonInstall };
}

async function main() {
  const args = process.argv.slice(2);
  const verbose = args.includes('--verbose') || args.includes('-v');

  const only = parseCliArgs(args).job?.split(',');
  const noInstall = args.includes('--no-install');
  const forceInstall = args.includes('--install');
  const fast = args.includes('--fast');
  const serial = args.includes('--serial') || verbose;
  const strict = args.includes('--strict');
  const timeoutArg = args.find((a) => a.startsWith('--timeout-ms='))?.slice(13);
  const rawTimeout = timeoutArg ?? process.env.CI_STEP_TIMEOUT_MS;
  const parsedTimeout = rawTimeout === undefined ? DEFAULT_STEP_TIMEOUT_MS : Number(rawTimeout);
  // `--timeout-ms=0` means no timeout; only a non-finite value falls back.
  const timeoutMs = Number.isFinite(parsedTimeout) ? parsedTimeout : DEFAULT_STEP_TIMEOUT_MS;
  // An explicitly configured timeout (flag or env) is never overridden by
  // the per-step e2e budget; the default keeps the longer e2e budget.
  const timeoutExplicit = rawTimeout !== undefined && Number.isFinite(parsedTimeout);
  const noEvidence = args.includes('--no-evidence') || Boolean(only) || fast;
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

  const runOpts = { noInstall, forceInstall, fast, verbose, timeoutMs, timeoutExplicit, installLocks: new Map(), context: localPrContext() };
  const resultsByJob = new Map();

  if (serial) {
    for (const j of jobs) {
      resultsByJob.set(j.job, await runJob(j, runOpts));
    }
  } else {
    // Install missing deps once, prebuild functions/lib and the emulator
    // storefront once, then run every job's independent steps in parallel.
    // Prebuilding before the jobs start keeps `functions/lib` and `app/.astro`
    // from being written while another job is reading them.
    const installs = await prepareInstalls(jobs, runOpts);
    const prebuilt = await preparePrebuilds(jobs, runOpts);
    const shared = { installs, ...prebuilt };
    await Promise.all(jobs.map(async (j) => {
      resultsByJob.set(j.job, await runJobParallel(j, runOpts, shared));
    }));
  }

  let failed = 0;
  let skipped = 0;
  let skippedNonInstall = 0;
  for (const j of jobs) {
    const r = resultsByJob.get(j.job);
    lines.push(...r.lines);
    failed += r.failed;
    skipped += r.skipped;
    skippedNonInstall += r.skippedNonInstall;
  }
  const total = jobs.reduce((n, j) => n + j.steps.length, 0);
  const banner = ciSkipBanner({ skippedNonInstall });
  lines.push('', ciSummary({ failed, skipped, total }));
  if (banner) lines.push(banner);
  if (writeEvidence) {
    const out = join(root, '.ci-local.txt');
    writeFileSync(out, `${lines.join('\n')}\n`);
    console.log(`\n${ciSummary({ failed, skipped, total })} (details in .ci-local.txt)`);
    if (banner) console.log(banner);
  } else {
    console.log(`\n${ciSummary({ failed, skipped, total })} (skipped writing .ci-local.txt)`);
    if (banner) console.log(banner);
  }
  process.exit(failed || (strict && skippedNonInstall > 0) ? 1 : 0);
}

export function dirsForJobArg(jobArg) {
  if (!jobArg) return ['.', 'app', 'functions'];
  const map = {
    site: ['.', 'app'],
    functions: ['.', 'functions'],
    rules: ['.', 'functions'],
    e2e: ['.', 'app', 'functions'],
  };
  const dirs = new Set(['.']);
  for (const name of jobArg.split(',')) {
    for (const d of map[name] ?? ['.', 'app', 'functions']) dirs.add(d);
  }
  return [...dirs];
}

async function cliMain() {
  const args = process.argv.slice(2);
  if (args.some((a) => a === '--help' || a === '-h')) {
    printHelp();
    process.exit(0);
  }
  const { job } = parseCliArgs(args);
  const verbose = args.includes('--verbose') || args.includes('-v');
  if (args.includes('--setup-only')) {
    const dirs = ['.', 'app', 'functions'];
    const results = await Promise.all(dirs.map(async (dir) => {
      if (isDepsCurrent(dir)) {
        console.log(`SKIP  npm ci (${dir}) -- up to date`);
        return { dir, code: 0, tail: [] };
      }
      if (isLinkedNodeModules(dir)) {
        return { dir, code: 1, tail: [`${dir}/node_modules is a symlink/junction; refusing to run npm ci (would delete the target)`] };
      }
      console.log(`▶ npm ci (${dir})`);
      const res = await runNpmCiWithRetry('npm ci --prefer-offline --no-audit --no-fund', dir, {}, { verbose });
      return { dir, ...res };
    }));
    const bad = results.find((r) => r.code !== 0);
    if (bad) {
      if (!verbose && bad.tail.length) console.error(bad.tail.join('\n'));
      process.exit(bad.code);
    }
    process.exit(0);
  }
  const noInstall = args.includes('--no-install');
  const forceInstall = args.includes('--install');
  if (!noInstall && !forceInstall) {
    // Install missing deps for the selected jobs in parallel before loading
    // the workflow (root node_modules is needed for the yaml parser).
    const dirs = dirsForJobArg(job);
    const results = await Promise.all(dirs.map(async (dir) => {
      if (isDepsCurrent(dir)) return { dir, code: 0, tail: [] };
      if (isLinkedNodeModules(dir)) {
        return { dir, code: 1, tail: [`${dir}/node_modules is a symlink/junction; refusing to run npm ci (would delete the target)`] };
      }
      console.log(`▶ npm ci (${dir})`);
      const res = await runNpmCiWithRetry('npm ci --prefer-offline --no-audit --no-fund', dir, {}, { verbose });
      return { dir, ...res };
    }));
    const bad = results.find((r) => r.code !== 0);
    if (bad) {
      if (!verbose && bad.tail.length) console.error(bad.tail.join('\n'));
      process.exit(bad.code);
    }
  }
  await ensureRootDeps();
  await main();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await cliMain();
