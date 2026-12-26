// Runs one or more emulator-backed E2E suites against a single ephemeral
// Firebase emulator session, auto-building functions and a separate emulator
// storefront (build/app-emu) so production build/app is never overwritten.
//
//   npm run e2e                         # order, staff, fees, nav (one emulator boot)
//   npm run e2e -- order staff          # subset of suites
//   npm run e2e -- --no-build order     # reuse existing functions/lib & build/app-emu
//   npm run e2e -- --out=docs/evidence  # keep E2E screenshots/JSON in a chosen folder
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const emuSiteDir = join(root, 'build', 'app-emu');

export const E2E_SUITES = {
  order: 'tool/parity/order_e2e.mjs',
  staff: 'tool/parity/staff_e2e.mjs',
  fees: 'tool/parity/fees_e2e.mjs',
  nav: 'tool/staff_nav_check.mjs',
};

export const DEFAULT_E2E_SUITES = ['order', 'staff', 'fees', 'nav'];

/** Parses CLI flags and suite names for `node tool/e2e.mjs`. */
export function parseE2eArgs(argv = process.argv.slice(2)) {
  let noBuild = false;
  let runInner = false;
  let outDir = null;
  let siteDir = null;
  const suites = [];

  for (const arg of argv) {
    if (arg === '--no-build') noBuild = true;
    else if (arg === '--run-inner') runInner = true;
    else if (arg.startsWith('--out=')) outDir = arg.slice('--out='.length);
    else if (arg.startsWith('--site=')) siteDir = arg.slice('--site='.length);
    else if (arg.startsWith('--')) throw new Error(`Unknown flag: ${arg}`);
    else {
      for (const name of arg.split(',').filter(Boolean)) {
        if (!E2E_SUITES[name]) {
          throw new Error(`Unknown E2E suite "${name}". Available: ${Object.keys(E2E_SUITES).join(', ')}`);
        }
        if (!suites.includes(name)) suites.push(name);
      }
    }
  }
  return {
    noBuild,
    runInner,
    outDir: outDir ? resolve(outDir) : null,
    siteDir: siteDir ? resolve(siteDir) : emuSiteDir,
    suites: suites.length ? suites : [...DEFAULT_E2E_SUITES],
  };
}

function newestMtimeMs(paths) {
  let newest = 0;
  const walk = (current) => {
    if (!existsSync(current)) return;
    const st = statSync(current);
    if (!st.isDirectory()) {
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      return;
    }
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      walk(join(current, entry.name));
    }
  };
  for (const p of paths) walk(p);
  return newest;
}

export function runCommand(cmd, args, { env = process.env, cwd = root, timeoutMs = 15 * 60 * 1000, retries = 0 } = {}) {
  // Quote for cmd.exe: anything that could split or redirect the command
  // line under shell:true (spaces, quotes, and the cmd metacharacters).
  const quote = (a) => (/[\s"&|<>^%]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  const res =
    process.platform === 'win32'
      ? spawnSync([cmd, ...args].map(quote).join(' '), { cwd, env, stdio: 'inherit', shell: true, timeout: timeoutMs })
      : spawnSync(cmd, args, { cwd, env, stdio: 'inherit', timeout: timeoutMs });
  if (res.error) {
    console.error(`Command failed to run or timed out after ${timeoutMs}ms: ${cmd} ${args.join(' ')}`);
    console.error(res.error);
    process.exit(1);
  }
  if (res.status !== 0) {
    // Emulator port-race retry (2026-12-12 audit): with-java21 probes ports
    // free, closes them, then hands them to the emulator — a concurrent
    // worktree can claim one in between and the boot dies on a bind error.
    // The caller opts in with `retries: 1`; the retry re-runs the whole
    // command (including port allocation) once. stdio is inherited, so the
    // failed boot's output is already above; only the retry gets new lines.
    if (retries > 0) {
      console.error(`Command exited ${res.status}; retrying once (emulator port allocation raced a concurrent run?): ${cmd} ${args.join(' ')}`);
      return runCommand(cmd, args, { env, cwd, timeoutMs, retries: retries - 1 });
    }
    process.exit(res.status ?? 1);
  }
}

export function functionsNeedBuild() {
  const fnOut = join(root, 'functions', 'lib', 'index.js');
  const fnInputsMtime = newestMtimeMs([
    join(root, 'functions', 'src'),
    join(root, 'functions', 'package.json'),
    join(root, 'functions', 'tsconfig.json'),
  ]);
  return !existsSync(fnOut) || statSync(fnOut).mtimeMs < fnInputsMtime;
}

export function appEmuNeedsBuild(siteDir = emuSiteDir) {
  const emuMarker = join(siteDir, 'index.html');
  const appInputsMtime = newestMtimeMs([
    join(root, 'app', 'src'),
    join(root, 'app', 'public'),
    join(root, 'app', 'astro.config.mjs'),
    join(root, 'app', 'package.json'),
    join(root, 'app', 'tsconfig.json'),
  ]);
  return !existsSync(emuMarker) || statSync(emuMarker).mtimeMs < appInputsMtime;
}

function ensureBuilds(siteDir) {
  if (functionsNeedBuild()) {
    console.log('▶ Building functions...');
    runCommand('npm', ['--prefix', 'functions', 'run', 'build']);
  }

  if (appEmuNeedsBuild(siteDir)) {
    console.log(`▶ Building emulator storefront into ${siteDir}...`);
    runCommand('npm', ['--prefix', 'app', 'run', 'build'], {
      env: { ...process.env, PUBLIC_FIREBASE_EMULATORS: '1', LUNA_APP_OUT_DIR: siteDir },
    });
  }
}

async function deleteWithRetry(url) {
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, { method: 'DELETE', headers: { connection: 'close' }, signal: AbortSignal.timeout(10_000) });
      if (res.ok) return;
      lastErr = new Error(`Failed to reset emulator (${res.status} ${url})`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250 * attempt));
  }
  throw lastErr;
}

async function resetEmulators() {
  const project = process.env.GCLOUD_PROJECT;
  const fsHost = process.env.FIRESTORE_EMULATOR_HOST;
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  if (fsHost && project) {
    await deleteWithRetry(`http://${fsHost}/emulator/v1/projects/${project}/databases/(default)/documents`);
  }
  if (authHost && project) {
    await deleteWithRetry(`http://${authHost}/emulator/v1/projects/${project}/accounts`);
  }
}

async function runInnerSuites({ suites, siteDir, outDir }) {
  const tempOut = outDir ? null : mkdtempSync(join(tmpdir(), 'luna-e2e-out-'));
  const targetOut = outDir ?? tempOut;
  const summary = [];
  let failed = 0;

  try {
    for (let i = 0; i < suites.length; i++) {
      const name = suites[i];
      if (i > 0) {
        try {
          await resetEmulators();
        } catch (err) {
          // A flaked between-suite reset must not swallow the remaining
          // suites: record this one as failed and keep going so the summary
          // shows exactly which suite(s) never ran.
          console.log(`FAIL  e2e:${name} (0s) (emulator reset failed: ${err?.message ?? err})`);
          failed++;
          summary.push({ name, ok: false, secs: '0' });
          continue;
        }
      }
      const script = join(root, E2E_SUITES[name]);
      const t0 = Date.now();
      console.log(`\n▶ e2e:${name} (${E2E_SUITES[name]})`);
      const res = spawnSync(
        process.execPath,
        [script, `--site=${siteDir}`, `--out=${targetOut}`],
        { cwd: root, env: process.env, stdio: 'inherit', timeout: 10 * 60 * 1000 },
      );
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      const ok = res.status === 0;
      if (!ok) {
        const why = res.error ? `: ${res.error.message}` : res.signal ? ` (signal ${res.signal})` : '';
        console.log(`FAIL  e2e:${name} (${secs}s)${why}`);
        if (res.error) console.log(res.error);
      }
      if (!ok) failed++;
      summary.push({ name, ok, secs });
      console.log(`${ok ? 'PASS' : 'FAIL'}  e2e:${name} (${secs}s)`);
    }
  } finally {
    if (tempOut) {
      try {
        rmSync(tempOut, { recursive: true, force: true });
      } catch {}
    }
  }

  console.log('\nE2E summary:');
  for (const s of summary) console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.name.padEnd(6)} ${s.secs}s`);
  if (failed) process.exit(1);
}

async function main() {
  const opts = parseE2eArgs();
  if (opts.runInner) {
    await runInnerSuites(opts);
    return;
  }

  if (!opts.noBuild) ensureBuilds(opts.siteDir);

  const innerArgs = [
    'tool/e2e.mjs',
    '--run-inner',
    `--site=${opts.siteDir}`,
    ...(opts.outDir ? [`--out=${opts.outDir}`] : []),
    ...opts.suites,
  ];
  const innerCmd = [process.execPath, ...innerArgs]
    .map((a) => (/[\s"&|<>^%]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
    .join(' ');

  runCommand(process.execPath, [
    'tool/with-java21.mjs',
    '--ephemeral-emulators',
    'npm',
    'exec',
    '--no',
    '--',
    'firebase-tools',
    'emulators:exec',
    '--project',
    'demo-lunaexpress',
    '--only',
    'auth,firestore,functions',
    innerCmd,
  ], { retries: 1 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
