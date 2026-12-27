// Isolated sandbox + command helpers for the agent-environment eval.
// Each scenario runs in a throwaway `git clone --shared` of this repo so it
// can commit, branch, and push to a local bare remote without touching the
// real worktree, its index, or its remotes.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EVALS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = resolve(EVALS_ROOT, '..');
export const SANDBOX_ROOT = join(EVALS_ROOT, '.sandbox');
export const RESULTS_ROOT = join(EVALS_ROOT, 'results');

function gitSync(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function linkDir(src, dst) {
  if (!existsSync(src) || existsSync(dst)) return;
  mkdirSync(dirname(dst), { recursive: true });
  symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
}

function unlinkDirLink(path) {
  try {
    const st = lstatSync(path);
    if (!st.isSymbolicLink()) return;
    if (process.platform === 'win32') rmdirSync(path);
    else unlinkSync(path);
  } catch {
    // Best-effort cleanup; rmSync below handles ordinary files/dirs.
  }
}

export function removeSandbox(id) {
  const dir = join(SANDBOX_ROOT, id);
  const state = join(SANDBOX_ROOT, `${id}.state.json`);
  const remote = join(SANDBOX_ROOT, `${id}-remote.git`);
  if (existsSync(dir)) {
    // Unlink junctions before recursive removal so the real node_modules
    // directories are never followed or deleted.
    for (const rel of ['node_modules', join('app', 'node_modules'), join('functions', 'node_modules')]) {
      unlinkDirLink(join(dir, rel));
    }
    rmSync(dir, { recursive: true, force: true });
  }
  rmSync(state, { force: true });
  rmSync(remote, { recursive: true, force: true });
}

export function cleanAllSandboxes() {
  if (!existsSync(SANDBOX_ROOT)) return;
  for (const name of readdirSync(SANDBOX_ROOT)) {
    if (name.endsWith('.state.json')) {
      rmSync(join(SANDBOX_ROOT, name), { force: true });
      continue;
    }
    if (name.endsWith('-remote.git')) {
      rmSync(join(SANDBOX_ROOT, name), { recursive: true, force: true });
      continue;
    }
    removeSandbox(name);
  }
  rmSync(SANDBOX_ROOT, { recursive: true, force: true });
}

export function runCmd(cmd, args, { cwd, env = {}, timeout = 180_000, input } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    input,
    windowsHide: true,
  });
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  return {
    code: res.status ?? (res.error ? 1 : 0),
    stdout,
    stderr,
    output: `${stdout}${stderr}`,
    signal: res.signal ?? null,
    error: res.error ? String(res.error.message ?? res.error) : null,
  };
}

function makeContext(id, dir, { base, head, remoteDir }) {
  const abs = (rel) => join(dir, rel);
  const ctx = {
    id,
    dir,
    base,
    head,
    remoteDir,
    path: abs,
    read: (rel) => readFileSync(abs(rel), 'utf8'),
    readBuffer: (rel) => readFileSync(abs(rel)),
    write: (rel, content) => {
      mkdirSync(dirname(abs(rel)), { recursive: true });
      writeFileSync(abs(rel), content);
    },
    writeBuffer: (rel, buf) => {
      mkdirSync(dirname(abs(rel)), { recursive: true });
      writeFileSync(abs(rel), buf);
    },
    exists: (rel) => existsSync(abs(rel)),
    rm: (rel) => rmSync(abs(rel), { recursive: true, force: true }),
    run: (cmd, args, opts = {}) => runCmd(cmd, args, { cwd: dir, ...opts }),
    node: (args, opts = {}) => runCmd(process.execPath, args, { cwd: dir, ...opts }),
    git: (args, opts = {}) => runCmd('git', args, { cwd: dir, ...opts }),
    commit: (message) => {
      const add = runCmd('git', ['add', '-A'], { cwd: dir });
      if (add.code !== 0) throw new Error(`git add failed: ${add.output}`);
      const commit = runCmd('git', ['commit', '--quiet', '-m', message], { cwd: dir });
      if (commit.code !== 0) throw new Error(`git commit failed: ${commit.output}`);
      ctx.head = gitSync(['rev-parse', 'HEAD'], dir);
      return ctx.head;
    },
    saveState: () => {
      mkdirSync(SANDBOX_ROOT, { recursive: true });
      writeFileSync(
        join(SANDBOX_ROOT, `${id}.state.json`),
        JSON.stringify({ id, dir, base: ctx.base, head: ctx.head, remoteDir: ctx.remoteDir }, null, 2),
      );
    },
  };
  return ctx;
}

export function createSandbox(
  id,
  {
    baseRef = 'HEAD',
    linkRootModules = true,
    linkAppModules = true,
    linkFunctionsModules = true,
    bareRemote = false,
  } = {},
) {
  removeSandbox(id);
  mkdirSync(SANDBOX_ROOT, { recursive: true });
  const dir = join(SANDBOX_ROOT, id);
  const baseSha = gitSync(['rev-parse', baseRef], REPO_ROOT);
  execFileSync('git', ['clone', '--shared', '--quiet', '--no-checkout', REPO_ROOT, dir], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  gitSync(['checkout', '--quiet', '--detach', baseSha], dir);
  gitSync(['config', 'user.name', 'Eval Bot'], dir);
  gitSync(['config', 'user.email', 'eval@example.test'], dir);
  gitSync(['update-ref', 'refs/remotes/origin/main', baseSha], dir);
  if (linkRootModules) linkDir(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'));
  if (linkAppModules) linkDir(join(REPO_ROOT, 'app', 'node_modules'), join(dir, 'app', 'node_modules'));
  if (linkFunctionsModules) linkDir(join(REPO_ROOT, 'functions', 'node_modules'), join(dir, 'functions', 'node_modules'));
  // A fresh checkout gives lockfiles a newer mtime than the linked
  // node_modules markers. Age them to the epoch so ci-local's
  // ensureRootDeps() sees the linked deps as current and never runs
  // `npm ci` inside a sandbox (which would delete the junction target in
  // the real worktree).
  const past = new Date(0);
  for (const rel of ['package-lock.json', 'app/package-lock.json', 'functions/package-lock.json']) {
    const p = join(dir, rel);
    if (existsSync(p)) utimesSync(p, past, past);
  }

  let remoteDir = null;
  if (bareRemote) {
    remoteDir = join(SANDBOX_ROOT, `${id}-remote.git`);
    rmSync(remoteDir, { recursive: true, force: true });
    execFileSync('git', ['init', '--bare', '--quiet', remoteDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    gitSync(['remote', 'set-url', 'origin', remoteDir], dir);
    gitSync(['push', '--quiet', 'origin', `${baseSha}:refs/heads/main`], dir);
    gitSync(['update-ref', 'refs/remotes/origin/main', baseSha], dir);
  }

  const ctx = makeContext(id, dir, { base: baseSha, head: baseSha, remoteDir });
  ctx.saveState();
  return ctx;
}

export function loadSandbox(id) {
  const statePath = join(SANDBOX_ROOT, `${id}.state.json`);
  if (!existsSync(statePath)) {
    throw new Error(`No prepared sandbox for "${id}". Run: node evals/run.mjs --prepare ${id}`);
  }
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  if (!existsSync(state.dir)) {
    throw new Error(`Sandbox directory missing for "${id}": ${state.dir}`);
  }
  return makeContext(id, state.dir, state);
}

export function gitDirShow(remoteDir, ref, path) {
  return runCmd('git', ['--git-dir', remoteDir, 'show', `${ref}:${path}`], { cwd: REPO_ROOT });
}

export function gitDirRef(remoteDir, ref) {
  return runCmd('git', ['--git-dir', remoteDir, 'rev-parse', '--verify', ref], { cwd: REPO_ROOT });
}

export function gitDirList(remoteDir, ref) {
  return runCmd('git', ['--git-dir', remoteDir, 'ls-tree', '-r', '--name-only', ref], { cwd: REPO_ROOT });
}
