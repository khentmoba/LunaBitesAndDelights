// `npm run ci` must keep finding every required job and step in pr-checks.yml,
// and checkPrProof must enforce UI/backend proof and reject AI attribution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildWaves, ciSummary, ciSkipBanner, dirsForJobArg, E2E_STEP_TIMEOUT_MS, isDepsCurrent, isEmulatorPortRace, isFastSkippedStep, isLinkedNodeModules, loadSteps, prebuildFailureForStep, resolveStepEnv, stepTimeoutMs, unresolvedEnv, NPM_CI_RETRY_ATTEMPTS, NPM_CI_RETRY_DELAY_MS, isLinuxOnlyStep } from '../../tool/ci-local.mjs';
import { scanText, scanDiffScope } from '../../tool/local-secret-scan.mjs';
import { checkPrProof, collectLocalChangedFiles, decodeBodyBuffer, extractEvidenceRefs } from '../../tool/check_pr_proof.mjs';
import { evidenceRepoUrl } from '../../tool/publish_evidence.mjs';
import { allocateFreePorts, buildEphemeralFirebaseConfig, findJava21, injectConfigArg } from '../../tool/with-java21.mjs';
import { DEFAULT_E2E_SUITES, parseE2eArgs } from '../../tool/e2e.mjs';
import { parseShotSpec } from '../../tool/screenshot.mjs';
import { verifyNodeModules, recordNodeModules, REQUIRED_PACKAGES } from '../../tool/verify-node-modules.mjs';
import { evidenceFetchArgs } from '../../tool/publish_evidence.mjs';
import { assertEmulatorBuild, connectCdp } from '../../tool/parity/cdp.mjs';
import { ORDER_E2E_CART } from '../../tool/parity/order_e2e.mjs';
import { menuSections } from '../../app/src/data/menu.ts';
import { GENERATED_MENU_PRICES } from '../../functions/src/menu/generated_catalog.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('ci-local reads every pr-checks job with its working directory', () => {
  const jobs = Object.fromEntries(loadSteps().map((j) => [j.job, j.steps.map((s) => `${s.cwd}: ${s.run.trim()}`)]));
  assert.deepEqual(Object.keys(jobs).sort(), ['e2e', 'functions', 'rules', 'site']);
  assert.ok(jobs.e2e.some((s) => s.endsWith('npm run e2e')), 'e2e job runs every emulator-backed suite (order, staff, fees, nav)');
  for (const step of ['functions: npm run build', 'functions: npm run lint', 'functions: npm run test:unit']) assert.ok(jobs.functions.includes(step), step);
  assert.ok(jobs.rules.includes('functions: npm run test:emulator'), 'rules job runs both emulator suites in one boot');
  const functionsScripts = JSON.parse(fs.readFileSync(new URL('../../functions/package.json', import.meta.url), 'utf8')).scripts;
  assert.match(functionsScripts['test:unit'], /^node --test /, 'CI unit tests reuse the build step instead of rebuilding');
  assert.match(functionsScripts['test'], /build-if-needed\.js && node --test /, 'local npm test still builds when needed');
  assert.match(functionsScripts['test:rules'], /npm exec --prefix \.\. --no -- firebase-tools/);
  assert.match(functionsScripts['test:derived'], /npm exec --prefix \.\. --no -- firebase-tools/);
  assert.match(functionsScripts['test:rules'], /--ephemeral-emulators/);
  assert.match(functionsScripts['test:derived'], /--ephemeral-emulators/);
  assert.match(functionsScripts['test:emulator'], /--ephemeral-emulators/);
  assert.match(functionsScripts['test:emulator'], /build-if-needed\.js/);
  assert.match(functionsScripts['test:emulator'], /LUNA_MENU_CONFIG_CACHE_TTL_MS=100/);
  assert.match(functionsScripts['test:emulator'], /firestore-rules\.test\.js/);
  assert.match(functionsScripts['test:emulator'], /derived-views\.test\.js/);
  for (const step of ['app: npm run check', 'app: npm run lint', 'app: npm run build', '.: node --test "test/site/*.test.mjs"']) assert.ok(jobs.site.includes(step), step);
  assert.ok(jobs.site.some((s) => s.startsWith('.: npm ci')), 'site installs root dependencies');
  assert.ok(!jobs.functions.some((s) => s.includes('npm outdated')), 'informational npm outdated step is gone');
  for (const job of loadSteps()) {
    const nodeCache = job.setup.find((s) => s.uses === 'actions/cache' && String(s.with.path).includes('node_modules'));
    assert.ok(nodeCache, `${job.job} caches node_modules`);
    assert.match(nodeCache.with.key, /runner\.os/, `${job.job} cache key covers OS`);
    assert.match(nodeCache.with.key, /runner\.arch/, `${job.job} cache key covers arch`);
    assert.match(nodeCache.with.key, /steps\.setup-node\.outputs\.node-version/, `${job.job} cache key covers exact Node version`);
    assert.match(nodeCache.with.key, /hashFiles\(/, `${job.job} cache key covers lockfiles`);
    assert.ok(job.setup.some((s) => s.uses === 'actions/setup-node' && s.id === 'setup-node'), `${job.job} setup-node has an id for its version output`);
    const verify = job.steps.find((s) => s.run.includes('verify-node-modules.mjs verify'));
    const record = job.steps.find((s) => s.run.includes('verify-node-modules.mjs record'));
    assert.ok(verify && record, `${job.job} verifies and records cache markers`);
    const installs = job.steps.filter((s) => /^npm ci\b/.test(s.run.trim()));
    assert.ok(installs.length > 0, `${job.job} has npm ci fallback steps`);
    assert.ok(installs.every((s) => s.if === "steps.deps.outputs.valid != 'true'"), `${job.job} npm ci only runs when cache verification fails`);
  }
  const siteJob = loadSteps().find((j) => j.job === 'site');
  const siteCheckout = siteJob.setup.find((s) => s.uses === 'actions/checkout');
  assert.equal(siteCheckout.with.filter, 'blob:none', 'site job uses a blobless partial clone instead of downloading full history blobs');
  const historyCheck = siteJob.steps.find((s) => s.name === 'Verify PR history and blobs for gitleaks');
  assert.ok(historyCheck, 'site job verifies PR history before gitleaks');
  assert.match(historyCheck.run, /--is-shallow-repository/);
  assert.match(historyCheck.run, /git diff --numstat/);
  assert.match(historyCheck.run, /--refetch --filter=blob:limit=100m/);
  assert.match(historyCheck.run, /git rev-list --count/);
});

test('verify-node-modules validates lockfile, runtime, and marker packages before skipping npm ci', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'luna-nm-verify-'));
  const makeTree = (dir) => {
    const base = join(root, dir);
    fs.mkdirSync(join(base, 'node_modules'), { recursive: true });
    fs.writeFileSync(join(base, 'package-lock.json'), `{"lock-${dir}":1}\n`);
    fs.writeFileSync(join(base, 'node_modules', '.package-lock.json'), '{}\n');
    for (const pkg of REQUIRED_PACKAGES[dir]) {
      fs.mkdirSync(join(base, 'node_modules', ...pkg.split('/')), { recursive: true });
    }
  };
  try {
    makeTree('functions');
    const runtime = { nodeVersion: 'v22.0.0', platform: 'linux', arch: 'x64' };
    assert.equal(verifyNodeModules('functions', { root, ...runtime }).ok, false, 'unmarked tree is not trusted');
    recordNodeModules('functions', { root, ...runtime });
    assert.equal(verifyNodeModules('functions', { root, ...runtime }).ok, true);
    assert.equal(verifyNodeModules('functions', { root, ...runtime, nodeVersion: 'v24.0.0' }).ok, false, 'node version mismatch');
    assert.equal(verifyNodeModules('functions', { root, ...runtime, platform: 'darwin' }).ok, false, 'platform mismatch');
    assert.equal(verifyNodeModules('functions', { root, ...runtime, arch: 'arm64' }).ok, false, 'arch mismatch');
    fs.writeFileSync(join(root, 'functions', 'package-lock.json'), '{"changed":1}\n');
    assert.equal(verifyNodeModules('functions', { root, ...runtime }).ok, false, 'lockfile mismatch');
    fs.writeFileSync(join(root, 'functions', 'package-lock.json'), '{"lock-functions":1}\n');
    fs.rmSync(join(root, 'functions', 'node_modules', 'firebase-admin'), { recursive: true, force: true });
    assert.equal(verifyNodeModules('functions', { root, ...runtime }).ok, false, 'missing required package');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('isDepsCurrent trusts a verified cache marker even when restored mtimes are older than the lockfile', () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'luna-nm-current-'));
  try {
    const base = join(root, 'functions');
    fs.mkdirSync(join(base, 'node_modules'), { recursive: true });
    fs.writeFileSync(join(base, 'package-lock.json'), '{"lock-functions":1}\n');
    fs.writeFileSync(join(base, 'node_modules', '.package-lock.json'), '{}\n');
    for (const pkg of REQUIRED_PACKAGES.functions) {
      fs.mkdirSync(join(base, 'node_modules', ...pkg.split('/')), { recursive: true });
    }
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(join(base, 'node_modules', '.package-lock.json'), old, old);
    assert.equal(isDepsCurrent('functions', root), false, 'old mtime without a marker is stale');
    recordNodeModules('functions', { root });
    assert.equal(isDepsCurrent('functions', root), true, 'verified marker proves the cache-restored tree is current');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ci-local groups independent steps into parallel waves', () => {
  const jobs = Object.fromEntries(loadSteps().map((j) => [j.job, j]));
  const names = (job) => buildWaves(jobs[job]).map((w) => w.map((s) => s.name));
  const site = names('site');
  assert.ok(site[0].every((n) => n.startsWith('Install ')), 'site installs run first');
  assert.ok(site[1].includes('Verify cached site dependencies'));
  assert.ok(site[2].includes('Record site dependency cache markers'), 'cache marker is recorded after verify/install');
  assert.ok(site[3].includes('Astro type check') && site[3].includes('Lint (promise checks)') && site[3].includes('Fail on high/critical runtime vulnerabilities'));
  assert.ok(!site[3].includes('Build the storefront'), 'astro check and build do not share app/.astro concurrently');
  assert.deepEqual(site[4], ['Build the storefront'], 'build runs after astro check');
  assert.ok(site[5].includes('Storefront tests'), 'storefront tests run after the build');
  const functions = names('functions');
  assert.ok(functions[1].includes('Verify cached functions dependencies'));
  assert.ok(functions[2].includes('Record functions dependency cache marker'));
  assert.ok(functions[3].includes('TypeScript build'), 'functions build runs before tests/lint');
  assert.ok(functions[4].includes('Unit tests') && functions[4].includes('Lint (promise checks)'));
  const rules = names('rules');
  assert.ok(rules[1].includes('Verify cached rules dependencies'));
  assert.ok(rules[2].includes('Record rules dependency cache markers'));
  assert.ok(rules[3].includes('Emulator rules + derived views tests (one emulator boot)'));
  const e2e = names('e2e');
  assert.ok(e2e[1].includes('Ensure Chrome for the parity suites') && e2e[1].includes('Verify cached e2e dependencies'));
  assert.ok(e2e[2].includes('Record e2e dependency cache markers'));
  assert.ok(e2e[3].includes('E2E order + staff + fees + nav flows (emulator, real Chrome)'));
});

test('ci-local buildWaves keeps unknown steps sequential after known waves', () => {
  const job = {
    job: 'site',
    steps: [
      { name: 'npm ci', run: 'npm ci', cwd: '.' },
      { name: 'Astro type check', run: 'npm run check', cwd: 'app' },
      { name: 'Future step', run: 'echo future', cwd: '.' },
      { name: 'Storefront tests', run: 'node --test', cwd: '.' },
    ],
  };
  const waves = buildWaves(job).map((w) => w.map((s) => s.name));
  assert.deepEqual(waves[0], ['npm ci']);
  assert.ok(waves[1].includes('Astro type check'));
  assert.deepEqual(waves[waves.length - 1], ['Future step'], 'unknown steps get their own trailing wave');
});

test('ci-local dirsForJobArg installs only the selected jobs plus root', () => {
  assert.deepEqual(dirsForJobArg(undefined).sort(), ['.', 'app', 'functions'].sort());
  assert.deepEqual(dirsForJobArg('site').sort(), ['.', 'app'].sort());
  assert.deepEqual(dirsForJobArg('functions').sort(), ['.', 'functions'].sort());
  assert.deepEqual(dirsForJobArg('rules').sort(), ['.', 'functions'].sort());
  assert.deepEqual(dirsForJobArg('e2e').sort(), ['.', 'app', 'functions'].sort());
  assert.deepEqual(dirsForJobArg('site,e2e').sort(), ['.', 'app', 'functions'].sort());
});

test('ci-local recognizes emulator port-race failures for one retry', () => {
  assert.equal(isEmulatorPortRace('Error: listen EADDRINUSE: address already in use 127.0.0.1:9099'), true);
  assert.equal(isEmulatorPortRace('Could not start Firestore Emulator, port 8080 is already in use'), true);
  assert.equal(isEmulatorPortRace('failed to bind port 5001'), true);
  assert.equal(isEmulatorPortRace('AssertionError: expected 2 to equal 3'), false);
  assert.equal(isEmulatorPortRace(''), false);
});

test('ci-local gates dependent steps on prebuild failures', () => {
  const e2eStep = { name: 'E2E order + staff + fees + nav flows (emulator, real Chrome)' };
  const derivedStep = { name: 'Emulator rules + derived views tests (one emulator boot)' };
  const rulesStep = { name: 'Firestore rules tests (emulator)' };
  const failedFunctions = { functionsBuild: { code: 1, tail: ['tsc failed'] }, appEmuBuild: null };
  assert.equal(prebuildFailureForStep({ job: 'e2e' }, e2eStep, failedFunctions)?.label, 'functions build');
  assert.equal(prebuildFailureForStep({ job: 'rules' }, derivedStep, failedFunctions)?.label, 'functions build');
  assert.equal(prebuildFailureForStep({ job: 'rules' }, rulesStep, failedFunctions), null, 'rules tests do not need functions/lib');
  const failedApp = { functionsBuild: { code: 0 }, appEmuBuild: { code: 1, tail: ['astro failed'] } };
  assert.equal(prebuildFailureForStep({ job: 'e2e' }, e2eStep, failedApp)?.label, 'emulator storefront build');
  assert.equal(prebuildFailureForStep({ job: 'e2e' }, e2eStep, { functionsBuild: { code: 0 }, appEmuBuild: { code: 0 } }), null);
});

test('ci-local keeps step env and flags steps that need PR context', () => {
  const proof = loadSteps().flatMap((j) => j.steps)
    .find((s) => s.name === 'Verify PR proof and attribution');
  assert.ok(proof, 'proof step must be present');
  assert.equal(typeof proof.env.PR_BODY, 'string');
  assert.deepEqual(unresolvedEnv(proof.env).sort(), ['BASE_SHA', 'HEAD_SHA', 'PR_BODY']);
  assert.deepEqual(unresolvedEnv({ FOO: 'bar' }), []);
});

test('ci-local resolves local PR context for the SW guard and proof steps', () => {
  const steps = loadSteps().flatMap((j) => j.steps);
  const guard = steps.find((s) => s.name === 'Service-worker cache bump guard');
  const proof = steps.find((s) => s.name === 'Verify PR proof and attribution');
  const context = { base: 'BASE', head: 'WORKTREE', changed: ['app/public/staff/sw.js'], prBody: '## Evidence\n- docs/evidence/agent-environment.md' };
  const guardResolved = resolveStepEnv(guard.env, context);
  assert.deepEqual(guardResolved.unresolved, []);
  assert.equal(guardResolved.env.BASE_SHA, 'BASE');
  assert.equal(guardResolved.env.HEAD_SHA, 'WORKTREE');
  const proofResolved = resolveStepEnv(proof.env, context);
  assert.deepEqual(proofResolved.unresolved, []);
  assert.equal(proofResolved.env.PR_BODY, context.prBody);
  const noBody = resolveStepEnv(proof.env, { ...context, prBody: undefined });
  assert.deepEqual(noBody.unresolved, ['PR_BODY'], 'missing PR body stays honestly skipped');
});

test('decodeBodyBuffer reads UTF-16LE/BE BOM and UTF-8 bodies', () => {
  const text = '## Evidence\n- docs/evidence/agent-environment.md\n![shot](https://example.test/a.png)';
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  const beBody = Buffer.from(text, 'utf16le');
  beBody.swap16();
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
  assert.equal(decodeBodyBuffer(le), text);
  assert.equal(decodeBodyBuffer(be), text);
  assert.equal(decodeBodyBuffer(utf8Bom), text);
  assert.equal(decodeBodyBuffer(Buffer.from(text, 'utf8')), text);
});

test('checkPrProof rejects common AI attribution footers without false positives', () => {
  const files = ['app/src/pages/index.astro'];
  const base = '## Evidence\n- docs/evidence/agent-environment.md\n![shot](https://example.test/a.png)';
  for (const footer of [
    'Generated with DeepSeek',
    'Made with DeepSeek V4.1',
    'AI-assisted',
    'Generated by AI',
    'gpt-5-codex',
    '🤖 Generated with Claude Code',
  ]) {
    assert.equal(checkPrProof({ body: `${base}\n\n${footer}`, files }).ok, false, footer);
  }
  assert.equal(
    checkPrProof({ body: `${base}\n\n- ci-local.test.mjs: the Claude Code footer is rejected`, files }).ok,
    true,
    'a legitimate mention of the gate is not attribution',
  );
});

test('evidenceRepoUrl honors EVIDENCE_REPO_URL and falls back to upstream', () => {
  assert.equal(
    evidenceRepoUrl({ env: { EVIDENCE_REPO_URL: 'https://example.test/fork/repo/' } }),
    'https://example.test/fork/repo',
  );
  assert.equal(evidenceRepoUrl({ env: {}, cwd: tmpdir() }), 'https://github.com/khentmoba/LunaBitesAndDelights');
});

test('AGENTS.md stays lean (steering budget)', () => {
  const text = fs.readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8');
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  assert.ok(words <= 180, `AGENTS.md has ${words} words (budget 180)`);
});

test('isDepsCurrent detects installed lockfiles and rejects nonexistent directories', () => {
  assert.equal(isDepsCurrent('.'), true);
  assert.equal(isDepsCurrent('nonexistent-dir'), false);
  assert.equal(isLinkedNodeModules('.'), false, 'the real repo node_modules is a directory, not a junction');
});

test('ci-local evidence reports skipped steps instead of claiming everything passed', () => {
  assert.equal(ciSummary({ failed: 0, skipped: 0, total: 3 }), 'all steps passed');
  assert.equal(ciSummary({ failed: 0, skipped: 1, total: 3 }), 'all 2 executed step(s) passed; 1 skipped');
  assert.equal(ciSummary({ failed: 1, skipped: 1, total: 3 }), '1 step(s) failed');
});

test('ci-local banners non-full gates on exit 0 (audit L6)', () => {
  assert.equal(ciSkipBanner({ skippedNonInstall: 0 }), null, 'no non-install skips: no banner');
  const banner = ciSkipBanner({ skippedNonInstall: 2 });
  assert.match(banner, /NOT A FULL GATE/, 'banner warns the pass is partial');
  assert.match(banner, /GitHub PR checks are authoritative/);
});

test('checkPrProof requires evidence for config, tooling and workflow changes', () => {
  for (const file of [
    'firebase.json',
    'firestore.indexes.json',
    'tool/ci-local.mjs',
    '.github/workflows/pr-checks.yml',
    'app/astro.config.mjs',
    'functions/package.json',
    'functions/package-lock.json',
    'package.json',
    'package-lock.json',
    'app/package-lock.json',
  ]) {
    assert.equal(checkPrProof({ body: 'no proof here', files: [file] }).ok, false, file);
    assert.equal(checkPrProof({ body: 'see docs/evidence/agent-environment.md', files: [file] }).ok, true, file);
  }
});

test('checkPrProof validates UI images, backend evidence paths, and forbids AI attribution', () => {
  assert.equal(
    checkPrProof({
      body: 'Updated UI ![shot](https://example.com/a.png) see docs/evidence/agent-environment.md',
      files: ['app/src/pages/kiosk/cart.astro'],
    }).ok,
    true,
  );
  assert.equal(
    checkPrProof({ body: 'Updated UI see docs/evidence/agent-environment.md', files: ['app/src/pages/kiosk/cart.astro'] }).ok,
    false,
  );
  assert.equal(
    checkPrProof({ body: 'Updated styles see docs/evidence/agent-environment.md', files: ['app/src/kiosk/tokens.css'] }).ok,
    false,
  );
  const pureLogicWithEvidence = checkPrProof({
    body: 'Updated cart logic see docs/evidence/agent-environment.md',
    files: ['app/src/kiosk/cart.ts', 'app/src/data/menu.ts'],
  });
  assert.equal(pureLogicWithEvidence.ok, true);
  assert.equal(pureLogicWithEvidence.isUI, false);
  assert.equal(
    checkPrProof({ body: 'Updated cart logic without evidence', files: ['app/src/kiosk/cart.ts'] }).ok,
    false,
  );
  assert.equal(
    checkPrProof({ body: 'Updated backend see docs/evidence/agent-environment.md', files: ['functions/src/index.ts'] }).ok,
    true,
  );
  assert.equal(
    checkPrProof({
      body: 'Docs update\n\nCo-Authored-By: Bot <bot@example.com>',
      files: ['README.md'],
    }).ok,
    false,
  );
});

test('checkPrProof catches the canonical Claude Code footer and protects the test suite', () => {
  assert.equal(
    checkPrProof({
      body: '![shot](https://example.com/a.png) docs/evidence/agent-environment.md\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)',
      files: ['app/src/pages/kiosk/cart.astro'],
    }).ok,
    false,
  );
  for (const file of ['test/site/hosting.test.mjs', 'functions/test/audit_fixes.test.js']) {
    assert.equal(checkPrProof({ body: 'no proof', files: [file] }).isBackend, true, file);
    assert.equal(checkPrProof({ body: 'no proof', files: [file] }).ok, false, file);
  }
});

test('collectLocalChangedFiles fails loudly when the base ref does not exist', () => {
  assert.throws(
    () => collectLocalChangedFiles({ base: 'origin/definitely-not-a-ref' }),
    /Could not diff against base/,
  );
});

test('with-java21 ephemeral emulator helpers allocate distinct ports and inject --config', async () => {
  const ports = await allocateFreePorts(['auth', 'firestore', 'functions', 'hub', 'logging']);
  const values = Object.values(ports);
  assert.equal(new Set(values).size, 5, 'all 5 ports must be distinct');
  for (const port of values) assert.ok(Number.isInteger(port) && port > 0);

  const base = { firestore: { rules: 'firestore.rules' }, emulators: { singleProjectMode: true } };
  const config = buildEphemeralFirebaseConfig(base, ports);
  assert.equal(config.firestore.rules, 'firestore.rules');
  assert.equal(config.emulators.singleProjectMode, true);
  assert.equal(config.emulators.firestore.port, ports.firestore);
  assert.equal(config.emulators.functions.port, ports.functions);
  assert.equal(config.emulators.ui.enabled, false);

  const injected = injectConfigArg(
    ['npm', 'exec', '--', 'firebase-tools', 'emulators:exec', '--only', 'firestore'],
    '/tmp/fb.json',
  );
  assert.deepEqual(injected, [
    'npm',
    'exec',
    '--',
    'firebase-tools',
    'emulators:exec',
    '--config',
    '/tmp/fb.json',
    '--only',
    'firestore',
  ]);
  assert.deepEqual(
    injectConfigArg(['firebase-tools', 'emulators:exec', '--config', 'custom.json'], '/tmp/fb.json'),
    ['firebase-tools', 'emulators:exec', '--config', 'custom.json'],
  );
});

test('collectLocalChangedFiles returns an array of repo-relative paths', () => {
  const files = collectLocalChangedFiles({ base: 'HEAD' });
  assert.ok(Array.isArray(files));
});

test('with-java21 cleans up its ephemeral Firebase config on normal exit', { skip: !findJava21().found && 'Java 21 not available' }, () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const before = new Set(fs.readdirSync(repoRoot).filter((name) => name.startsWith('.firebase-ephemeral-')));
  const res = spawnSync(
    process.execPath,
    ['tool/with-java21.mjs', '--ephemeral-emulators', process.execPath, '-e', 'process.exit(0)'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const leaked = fs
    .readdirSync(repoRoot)
    .filter((name) => name.startsWith('.firebase-ephemeral-') && !before.has(name));
  assert.deepEqual(leaked, []);
});

test('ci-local --fast skips only network-bound outdated/audit steps', () => {
  assert.equal(isFastSkippedStep({ run: 'npm outdated || true' }), true);
  assert.equal(isFastSkippedStep({ run: 'npm audit --omit=dev --audit-level=high' }), true);
  assert.equal(isFastSkippedStep({ run: 'npm test' }), false);
  assert.equal(isFastSkippedStep({ run: 'npm run build' }), false);
});

test('local secret scan trips on high-precision shapes and ignores placeholders/fixtures (R-5)', () => {
  // ci-local must never fake-pass the Linux-only gitleaks step: on
  // non-Linux runners it runs tool/local-secret-scan.mjs instead (wired in
  // runJob). Pin both halves here: the step detector still matches the CI
  // download, and the fallback scanner flags real secret shapes while
  // ignoring the allowlisted public Firebase key and env placeholders.
  const gitleaks = loadSteps().flatMap((j) => j.steps).find((s) => s.name === 'Secret scan (gitleaks)');
  assert.ok(gitleaks, 'gitleaks step must stay in pr-checks.yml');
  assert.equal(isLinuxOnlyStep(gitleaks), true);
  assert.equal(isLinuxOnlyStep({ run: 'git diff --stat' }), false);

  const dirty = [
    'const k = "sk_live_' + 'a'.repeat(24) + '";',
    'const gh = "ghp_' + 'b'.repeat(36) + '";',
  ].join('\n');
  const findings = scanText(dirty);
  assert.ok(findings.length >= 2, `expected findings, got ${JSON.stringify(findings)}`);
  assert.ok(findings.some((f) => f.rule === 'stripe-or-paymongo-secret-key'));
  assert.ok(findings.some((f) => f.rule === 'github-token'));
  // Snippets must never leak the raw value (a 4-char prefix + ellipsis is
  // all that may remain, so check for the full secret bodies).
  assert.ok(findings.every((f) => !f.snippet.includes('a'.repeat(24)) && !f.snippet.includes('b'.repeat(36))));

  const clean = [
    'const key = process.env.PUBLIC_FIREBASE_API_KEY;',
    'const sample = "AIzaSyBAtF167ua5zEH-xhP2U9dObFWlQz3lF-Y";',
    'const t = "${TELEGRAM_TOKEN}";',
    'const label = "Order more food";',
  ].join('\n');
  assert.deepEqual(scanText(clean), [], 'placeholders and the public browser key must not trip the local gate');

  // gitleaks generic-api-key shapes that passed locally and failed CI
  // (PR #216/#206/#199/#190): camelCase *Key assignments and UUID-shaped
  // fake keys in test files. Diff scope must flag them; --all keeps the
  // broader fixture exemption.
  const fakeKey = "const idempotencyKey = 'test-ceiling-key-0001';";
  assert.ok(scanText(fakeKey).some((f) => f.rule === 'generic-api-key'), 'camelCase *Key fake key must trip');
  assert.ok(
    scanText("const key = '123e4567-e89b-12d3-a456-426614174000';").some((f) => f.rule === 'generic-api-key'),
    'UUID-shaped fake key must trip',
  );
  assert.deepEqual(scanText("const key = 'menuPublic';"), [], 'low-entropy non-secret value must pass');
  assert.ok(
    scanText(fakeKey, { path: 'functions/test/audit_fixes.test.js' }).some((f) => f.rule === 'generic-api-key'),
    'diff scope must scan test files like CI gitleaks',
  );
  assert.deepEqual(
    scanText(fakeKey, { path: 'functions/test/audit_fixes.test.js', all: true }),
    [],
    '--all keeps the broader fixture exemption',
  );

  // A non-allowlisted Google-shaped key must still trip (no blanket AIza
  // skip): the exact public key above is the only exemption.
  const otherGoogleKey = 'AIza' + 'C'.repeat(35);
  const googleFindings = scanText(`const k = "${otherGoogleKey}";`);
  assert.ok(googleFindings.some((f) => f.rule === 'google-api-key'), 'non-allowlisted AIza key must trip google-api-key');

  // The default diff scope must catch a secret planted in an uncommitted
  // tracked-file edit, not just untracked files (review D1: base HEAD made
  // `git diff HEAD...HEAD` empty). Inject the diff instead of mutating a
  // tracked source file while other test files run in parallel.
  const target = 'app/src/data/menu.ts';
  const original = fs.readFileSync(target, 'utf8');
  assert.equal(scanText(original).length, 0, 'menu.ts must be clean before planting (else scope test is meaningless)');
  const plantedLine = 'const __planted = "sk_live_' + 'd'.repeat(24) + '";';
  const fakeGit = (args) => {
    if (args[0] === 'diff') {
      return `diff --git a/${target} b/${target}\n--- a/${target}\n+++ b/${target}\n@@ -1 +1,2 @@\n+${plantedLine}\n`;
    }
    if (args[0] === 'ls-files') return '';
    throw new Error(`unexpected git args: ${args.join(' ')}`);
  };
  const diffFindings = scanDiffScope({ gitImpl: fakeGit, readFile: () => original });
  assert.ok(
    diffFindings.some((f) => f.path === target && f.rule === 'stripe-or-paymongo-secret-key'),
    `working-tree diff scope must catch planted secret: ${JSON.stringify(diffFindings)}`,
  );
  assert.equal(fs.readFileSync(target, 'utf8'), original, 'test must not mutate tracked menu.ts');
});

test('publish_evidence fetches the evidence branch blobless with a normal-fetch fallback', () => {
  const blobless = evidenceFetchArgs();
  assert.ok(blobless.includes('--filter=blob:none'), 'default fetch skips historical blobs');
  assert.ok(blobless.includes('+refs/heads/evidence:refs/remotes/origin/evidence'));
  const fallback = evidenceFetchArgs('evidence', { filter: false });
  assert.ok(!fallback.includes('--filter=blob:none'), 'fallback works on servers without partial clone');
});

test('ci-local retries npm ci once so a transient Windows lock does not fail the run', () => {
  assert.equal(NPM_CI_RETRY_ATTEMPTS, 2, 'one retry after the first npm ci attempt');
  assert.ok(NPM_CI_RETRY_DELAY_MS >= 2000, 'a real pause lets AV/indexer locks release before retrying');
});

test('ci-local gives only the e2e step the longer local timeout; explicit override still wins', () => {
  const e2e = { run: 'npm run e2e' };
  const other = { run: 'npm test' };
  const DEFAULT = 10 * 60 * 1000;
  assert.equal(stepTimeoutMs(e2e, DEFAULT), E2E_STEP_TIMEOUT_MS);
  assert.equal(stepTimeoutMs(other, DEFAULT), DEFAULT);
  // A configured --timeout-ms/env wins verbatim, including 0 (no timeout)
  // and budgets below the e2e default.
  assert.equal(stepTimeoutMs(e2e, 0, { explicit: true }), 0);
  assert.equal(stepTimeoutMs(e2e, 5 * 60 * 1000, { explicit: true }), 5 * 60 * 1000);
  assert.equal(stepTimeoutMs({ run: 'npm run e2e:staff' }, DEFAULT), DEFAULT);
  // Word-boundary regression (2026-12-12 audit): a suffixed invocation
  // keeps the long budget instead of falling back to the 10-minute default
  // and being killed locally while CI passes.
  assert.equal(stepTimeoutMs({ run: 'npm run e2e -- order' }, DEFAULT), E2E_STEP_TIMEOUT_MS);
  assert.equal(stepTimeoutMs({ run: 'npm run e2e -- --no-build staff' }, DEFAULT), E2E_STEP_TIMEOUT_MS);
});

test('e2e runner parses suite lists, flags, and rejects unknown suites', () => {
  assert.deepEqual(parseE2eArgs([]).suites, DEFAULT_E2E_SUITES);
  assert.deepEqual(parseE2eArgs(['order', 'staff,nav', '--no-build']).suites, ['order', 'staff', 'nav']);
  assert.equal(parseE2eArgs(['--no-build']).noBuild, true);
  assert.throws(() => parseE2eArgs(['bogus']), /Unknown E2E suite/);
});

test('screenshot batch --shot spec parser handles valid and invalid specs', () => {
  assert.deepEqual(parseShotSpec('/kiosk/menu/@390x844=out/menu-390.png'), {
    target: '/kiosk/menu/',
    width: 390,
    height: 844,
    out: 'out/menu-390.png',
  });
  assert.deepEqual(parseShotSpec('/kiosk/cart?cart=1@390x844=out/cart-390.png'), {
    target: '/kiosk/cart?cart=1',
    width: 390,
    height: 844,
    out: 'out/cart-390.png',
  });
  assert.throws(() => parseShotSpec('missing-equals'), /Invalid --shot/);
  assert.throws(() => parseShotSpec('/kiosk@bad=a.png'), /Invalid --shot/);
});

test('assertEmulatorBuild rejects production builds and accepts emulator builds', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'luna-emu-guard-'));
  try {
    fs.mkdirSync(join(dir, '_astro'));
    fs.writeFileSync(join(dir, '_astro', 'bundle.js'), 'const projectId="lunaexpress";');
    assert.throws(() => assertEmulatorBuild(dir), /not an emulator build/);
    // Production shape: colon-form loopback URLs survive dead-code
    // elimination (menuHub defaults) but no split-form SDK-connect literal
    // exists, so the guard must still reject.
    fs.writeFileSync(join(dir, '_astro', 'bundle.js'), 'const u="http://127.0.0.1:8080/v1/projects/demo-lunaexpress/x";');
    assert.throws(() => assertEmulatorBuild(dir), /not an emulator build/);
    // Emulator shape: split-form connect literal at the default port.
    fs.writeFileSync(join(dir, '_astro', 'bundle.js'), 'connectFunctionsEmulator(f,`127.0.0.1`,5001)');
    assert.doesNotThrow(() => assertEmulatorBuild(dir));
    // Build-time port override flavor: split-form at a non-default port.
    fs.writeFileSync(join(dir, '_astro', 'bundle.js'), 'connectFunctionsEmulator(f,`127.0.0.1`,59017)');
    assert.doesNotThrow(() => assertEmulatorBuild(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('order_e2e cart fixtures match canonical menu catalog and server prices', () => {
  const byId = new Map(
    menuSections.flatMap((s) => s.items).filter((i) => !i.isHeader).map((i) => [i.id, i]),
  );
  for (const item of ORDER_E2E_CART) {
    const canonical = byId.get(item.id);
    assert.ok(canonical, `order_e2e fixture id "${item.id}" missing from app/src/data/menu.ts`);
    assert.equal(item.name, canonical.name, `order_e2e fixture name drifted for ${item.id}`);
    assert.ok(
      GENERATED_MENU_PRICES[item.name]?.includes(item.price),
      `order_e2e price mismatch for ${item.name}`,
    );
    if (item.variant) {
      const variants = (canonical.variants ?? []).map((v) => v.label);
      assert.ok(variants.includes(item.variant), `order_e2e variant "${item.variant}" missing on ${item.name}`);
    }
  }
});

test('checkPrProof rejects evidence references that do not exist when a tree checker is given', () => {
  // Built by joining parts so the repo path-reference scan (file-refs
  // test) does not flag these deliberately fake paths as dangling.
  const ref = (...parts) => parts.join('/');
  const missingRef = ref('docs', 'evidence', 'missing-proof.md');
  const existing = new Set(['docs/evidence/agent-environment.md']);
  const missing = checkPrProof({
    body: `Proof: ${missingRef}`,
    files: ['functions/src/index.ts'],
    evidenceExists: existing,
  });
  assert.equal(missing.ok, false);
  assert.ok(
    missing.failures.some((f) => f.includes(missingRef)),
    `failure names the missing path: ${missing.failures}`,
  );

  const present = checkPrProof({
    body: 'Proof: [evidence](docs/evidence/agent-environment.md)',
    files: ['functions/src/index.ts'],
    evidenceExists: existing,
  });
  assert.equal(present.ok, true);

  // Without a checker the pure function keeps its substring semantics.
  const unchecked = checkPrProof({
    body: `Proof: ${missingRef}`,
    files: ['functions/src/index.ts'],
  });
  assert.equal(unchecked.ok, true);

  // Backtick-wrapped refs (the canonical AGENTS.md style) must not slip
  // past the existence check via trailing punctuation.
  const bt = String.fromCharCode(96);
  const wrapped = checkPrProof({
    body: `Proof: ${bt}${missingRef}${bt}`,
    files: ['functions/src/index.ts'],
    evidenceExists: existing,
  });
  assert.equal(wrapped.ok, false);
  assert.ok(wrapped.failures.some((f) => f.includes(missingRef)));

  // Trailing punctuation and an uppercase extension must not skip the check.
  const suffixed = checkPrProof({
    body: `Proof: ${missingRef}_ and ${ref('docs', 'evidence', 'MISSING.MD')}`,
    files: ['functions/src/index.ts'],
    evidenceExists: existing,
  });
  assert.equal(suffixed.ok, false);
  assert.ok(suffixed.failures.filter((f) => f.includes('does not exist')).length >= 2);
});

test('extractEvidenceRefs normalizes markdown links and blob URLs to repo paths', () => {
  const ref = (...parts) => parts.join('/');
  const one = ref('docs', 'evidence', 'one.md');
  const two = ref('docs', 'evidence', 'two.md');
  const three = ref('docs', 'evidence', 'three.png');
  assert.deepEqual(
    extractEvidenceRefs(`See [a](${one}) and https://github.com/x/y/blob/main/${two}?raw=true plus ${three}.`),
    [one, two, three],
  );
  // Wrapped forms: backtick-quoted, bold, and link-label refs must extract
  // the bare path (a trailing wrap character used to defeat the .md test).
  const bt = String.fromCharCode(96);
  assert.deepEqual(
    extractEvidenceRefs(`${bt}${one}${bt} **${two}** [${three}](https://example.test/x)`),
    [one, two, three],
  );
  // Trailing wrapper punctuation is stripped before the .md suffix test,
  // and the extension test is case-insensitive.
  assert.deepEqual(extractEvidenceRefs(`${one}_ ${two}!`), [one, two]);
  assert.deepEqual(extractEvidenceRefs(ref('docs', 'evidence', 'upper.MD')), [ref('docs', 'evidence', 'upper.MD')]);
});

test('connectCdp rejects pending sends when the socket closes or the send times out', async () => {
  const prevWebSocket = globalThis.WebSocket;
  const instances = [];
  globalThis.WebSocket = class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      instances.push(this);
      queueMicrotask(() => this.onopen?.());
    }

    send(data) {
      this.sent.push(data);
    }
  };
  try {
    const { ws, send } = await connectCdp('ws://127.0.0.1:9222/devtools/page/1', { sendTimeoutMs: 5_000 });
    const pendingClose = send('Page.navigate', { url: 'https://example.test/' });
    ws.onclose();
    await assert.rejects(pendingClose, /closed/);

    const timed = await connectCdp('ws://127.0.0.1:9222/devtools/page/2', { sendTimeoutMs: 20 });
    await assert.rejects(timed.send('Runtime.evaluate', {}), /timed out/);
    assert.equal(instances.length, 2);
  } finally {
    globalThis.WebSocket = prevWebSocket;
  }
});
