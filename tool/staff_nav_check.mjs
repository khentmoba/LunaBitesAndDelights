// Headless check of the staff workspace navigation contract: the five screens
// swap inside one document, the URL and the active nav item follow, Back and
// Forward restore the right screen, and no screen logs an error.
//
//   PUBLIC_FIREBASE_EMULATORS=1 npm run build --prefix app
//   npm run build --prefix functions
//   npm run check:staff-nav
//
// Chrome runs --headless=new with audio muted; no window is opened.

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { REWRITTEN_TYPES, rewriteEmulatorPorts } from './parity/emulator_ports.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'functions', 'package.json'));
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { hashPassword } = require(join(root, 'functions', 'lib', 'util', 'security.js'));

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.split('=');
    return [k.replace(/^--/, ''), v.join('=') || true];
  }),
);
const siteDir = resolve(args.site ?? join(root, 'build', 'app'));
const outDir = resolve(args.out ?? join(root, 'docs', 'evidence'));
const chromePath = args.chrome ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) {
  throw new Error('Run inside emulators:exec with a demo- project');
}
mkdirSync(outDir, { recursive: true });

// A production build has no emulator branch, so the page would sign in against
// production Firebase: refuse before a single PIN reaches it.
const astroDir = join(siteDir, '_astro');
const emulatorBuild =
  existsSync(astroDir) &&
  readdirSync(astroDir).some((f) => f.endsWith('.js') && readFileSync(join(astroDir, f), 'utf8').includes('127.0.0.1:9099'));
if (!emulatorBuild) {
  throw new Error(`${siteDir} is not an emulator build; run PUBLIC_FIREBASE_EMULATORS=1 npm --prefix app run build first`);
}

initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = getFirestore();
const PIN = '246810';
const PASSWORD = 'kitchen-check';

/** Prior runs (and the e2e's deliberate wrong PIN) leave sign-in lockouts behind. */
for (const collection of ['login_attempts', 'rate_limits']) {
  const snap = await db.collection(collection).get();
  await Promise.all(snap.docs.map((doc) => doc.ref.delete()));
}
await db.doc('staff_accounts/anna').set({
  username: 'anna',
  role: 'staff',
  pinHash: hashPassword(PIN),
  passwordHash: hashPassword(PASSWORD),
  createdAt: new Date(),
});
for (let i = 0; i < 3; i += 1) {
  await db.doc(`customer_feedback/check-note-${i}`).set({
    category: ['bug', 'idea', 'menu'][i],
    message: `Check note ${i + 1}: the board scroll stutters on the kitchen tablet.`,
    contact: 'Ana Reyes',
    page: '/kiosk/menu',
    orderNumber: '',
    viewport: '390x844',
    status: 'open',
    telegramSent: false,
    createdAt: new Date(Date.now() - i * 60_000),
    resolvedAt: null,
    resolvedBy: null,
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain',
};
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  const p = normalize(decodeURIComponent(pathname)).replace(/^[\\/]+/, '');
  let file = join(siteDir, p);
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file) && existsSync(`${file}.html`)) file = `${file}.html`;
  if (!existsSync(file)) {
    res.writeHead(404);
    res.end();
    return;
  }
  const raw = readFileSync(file);
  const body = REWRITTEN_TYPES.has(extname(file)) ? Buffer.from(rewriteEmulatorPorts(raw.toString('utf8')), 'utf8') : raw;
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Content-Length': body.length });
  res.end(body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const { r, j } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) j(new Error(JSON.stringify(m.error)));
      else r(m.result);
    } else if (m.method) {
      for (const fn of listeners) fn(m);
    }
  };
  const send = (method, params = {}) =>
    new Promise((r, j) => {
      const n = ++id;
      pending.set(n, { r, j });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  return { send, on: (fn) => (listeners.add(fn), () => listeners.delete(fn)) };
}

const SCREENS = [
  { nav: 'Overview', path: '/staff/dashboard', root: '.dash .stat', active: '/staff/dashboard', blush: true },
  { nav: 'Menu', path: '/staff/menu', root: '.smenu [data-menu-list] .smenu-item', active: '/staff/menu', blush: true },
  { nav: 'Reports', path: '/staff/analytics', root: '.rep .rep__main .rcard', active: '/staff/analytics', blush: true },
  { nav: 'Notes', path: '/staff/notes', root: '.snotes [data-notes-body] .snotes-card', active: '/staff/notes', blush: true },
  { nav: 'Live Orders', path: '/staff/kds', root: '.kds [data-board] .kcol', active: '/staff/kds', blush: false },
];

const results = [];
const errors = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const profileDir = mkdtempSync(join(tmpdir(), 'luna-staff-check-'));
const debugPort = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(
  chromePath,
  ['--headless=new', '--mute-audio', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--hide-scrollbars', '--force-color-profile=srgb', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profileDir}`, 'about:blank'],
  { stdio: 'ignore' },
);

try {
  let version;
  for (let i = 0; i < 80 && !version; i += 1) {
    try {
      version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
    } catch {
      await sleep(150);
    }
  }
  const browser = await cdp(version.webSocketDebuggerUrl);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const s = await cdp(list.find((p) => p.id === targetId).webSocketDebuggerUrl);
  s.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push(`console.error ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    }
  });
  await s.send('Page.enable');
  await s.send('Runtime.enable');
  await s.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  const evaluate = async (expression) => {
    const out = await s.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.text ?? 'evaluate failed');
    return out.result.value;
  };
  const waitFor = async (expression, ms = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await evaluate(expression).catch(() => false)) return true;
      await sleep(100);
    }
    return false;
  };
  const shoot = async (name) => {
    const { data } = await s.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(outDir, name), Buffer.from(data, 'base64'));
    return name;
  };
  const state = () =>
    evaluate(
      `(() => ({ path: location.pathname, active: document.querySelector('.snav__link.is-active')?.getAttribute('href') ?? null, current: document.querySelector('.snav__link[aria-current="page"]')?.getAttribute('href') ?? null, title: document.title, shell: !!document.querySelector('.staff-shell'), blush: document.body.classList.contains('staff--blush') }))()`,
    );

  // ---- sign in ----
  await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/staff/` });
  check('sign-in gate renders', await waitFor(`!!document.querySelector('[data-digit="1"]')`, 45000));
  // The password form, not the keypad: this check is about navigation, and a
  // six-tap keypad race is a second thing that can fail.
  const signIn = async () =>
    evaluate(
      `(() => {
        const tab = document.querySelector('[data-mode="password"]');
        if (tab) tab.click();
        const form = document.querySelector('[data-form]');
        if (!form) return false;
        form.elements.namedItem('user').value = 'anna';
        form.elements.namedItem('pass').value = ${JSON.stringify(PASSWORD)};
        form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        return true;
      })()`,
    );
  let opened = (await signIn().catch(() => false)) && (await waitFor(`!!document.querySelector('.kds [data-board] .kcol')`, 45000));
  if (!opened) {
    // A cold emulator can take longer than the first attempt allows; try once more.
    console.error('first sign-in attempt did not open the board; retrying');
    opened = (await waitFor(`!!document.querySelector('[data-mode="password"]')`, 30000)) && (await signIn().catch(() => false)) && (await waitFor(`!!document.querySelector('.kds [data-board] .kcol')`, 45000));
  }
  check('sign-in opens the board', opened);
  if (!opened) {
    console.error(
      'login state:',
      await evaluate(`JSON.stringify({ path: location.pathname, err: document.querySelector('.login__error')?.textContent.trim() ?? null, snack: document.querySelector('.snack')?.textContent.trim() ?? null, board: !!document.querySelector('[data-board]') })`).catch(() => 'unavailable'),
      JSON.stringify(errors.slice(0, 3)),
    );
  }
  await sleep(1200);

  // ---- client-side navigation ----
  let loads = 0;
  s.on((m) => {
    if (m.method === 'Network.responseReceived' && m.params.type === 'Document') loads += 1;
  });
  await s.send('Network.enable');
  const startLoads = await evaluate(`performance.getEntriesByType('navigation').length`);

  for (const screen of SCREENS) {
    const before = await evaluate(`performance.timeOrigin`);
    await evaluate(`document.querySelector('.snav__link[href="${screen.active}"]').click(), true`);
    const ready = await waitFor(`!!document.querySelector('${screen.root}')`);
    await sleep(250);
    const now = await state();
    const sameDocument = (await evaluate(`performance.timeOrigin`)) === before;
    check(`nav ${screen.nav} renders`, ready && now.path === screen.path && now.shell, JSON.stringify({ path: now.path }));
    check(`nav ${screen.nav} stays in one document`, sameDocument);
    check(`nav ${screen.nav} marks the active link`, now.active === screen.active && now.current === screen.active, JSON.stringify({ active: now.active, current: now.current }));
    check(`nav ${screen.nav} sets the title`, typeof now.title === 'string' && now.title.length > 0, now.title);
    check(`nav ${screen.nav} sets the ground colour`, now.blush === screen.blush, JSON.stringify({ blush: now.blush }));
  }

  // ---- Back and Forward ----
  const back = [
    { steps: 1, expect: '/staff/notes', root: '.snotes [data-notes-body] .snotes-card' },
    { steps: 2, expect: '/staff/analytics', root: '.rep .rep__main .rcard' },
    { steps: 3, expect: '/staff/menu', root: '.smenu [data-menu-list] .smenu-item' },
  ];
  for (const b of back) {
    await evaluate(`history.go(-1), true`);
    const ok = await waitFor(`location.pathname === '${b.expect}' && !!document.querySelector('${b.root}')`, 15000);
    check(`back restores ${b.expect}`, ok, JSON.stringify(await state().catch(() => null)));
    await sleep(200);
  }
  await evaluate(`history.go(3), true`);
  check('forward returns to the board', await waitFor(`location.pathname === '/staff/kds' && !!document.querySelector('.kds [data-board] .kcol')`, 15000));
  await sleep(300);

  // ---- a cached screen still has its data ----
  await evaluate(`document.querySelector('.snav__link[href="/staff/dashboard"]').click(), true`);
  await waitFor(`!!document.querySelector('.dash .stat')`);
  const stats = await evaluate(`[...document.querySelectorAll('.stat__value')].map((v) => v.textContent)`);
  check('overview paints numbers from cache', stats.length > 0 && stats.some((v) => v && v !== '₱0'), JSON.stringify(stats));

  // ---- screenshots at the supported viewports ----
  for (const [w, h] of [[320, 720], [390, 844], [768, 1024], [1440, 900]]) {
    await s.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: w < 500 ? 2 : 1, mobile: w < 500 });
    await sleep(400);
    for (const screen of [{ nav: 'Overview', href: '/staff/dashboard' }, { nav: 'Menu', href: '/staff/menu' }, { nav: 'Live Orders', href: '/staff/kds' }]) {
      await evaluate(`document.querySelector('.snav__link[href="${screen.href}"]').click(), true`);
      await sleep(900);
      const name = await shoot(`ts-staff-nav-${screen.href.split('/').pop()}-${w}.png`);
      check(`screenshot ${name}`, true);
    }
  }
  await s.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(300);

  // ---- no full document loads during the whole run ----
  const endLoads = await evaluate(`performance.getEntriesByType('navigation').length`);
  check('no page reload during navigation', loads === 0 && startLoads === endLoads, JSON.stringify({ documents: loads, startLoads, endLoads }));

  // ---- logout from the nav returns to the kiosk ----
  await evaluate(`document.querySelector('button[data-snav="logout"]').click(), true`);
  check('logout leaves the workspace', await waitFor(`location.pathname === '/'`, 20000));
  check('no console errors', errors.length === 0, JSON.stringify(errors.slice(0, 4)));

  await browser.send('Browser.close').catch(() => {});
} finally {
  chrome.kill();
  server.close();
  await sleep(400);
  try {
    rmSync(profileDir, { recursive: true, force: true });
  } catch {
    // Best effort.
  }
}

const failed = results.filter((r) => !r.ok);
writeFileSync(join(outDir, 'ts-staff-nav-check.json'), `${JSON.stringify({ results, errors }, null, 2)}\n`);
console.log('');
console.log(`${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.error('failed:', failed.map((f) => f.name).join(', '));
  process.exit(1);
}
