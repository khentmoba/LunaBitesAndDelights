// Headless check of the staff workspace navigation contract: the five screens
// swap inside one document, the URL and the active nav item follow, Back and
// Forward restore the right screen, and no screen logs an error.
//
//   PUBLIC_FIREBASE_EMULATORS=1 npm run build --prefix app
//   npm run build --prefix functions
//   npm run check:staff-nav
//
// Chrome runs --headless=new with audio muted; no window is opened.

import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { assertEmulatorBuild, connectCdp as cdp, killChromeTree, parseCliArgs, startEmulatorSiteServer, waitForChromeDebugPort } from './parity/cdp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'functions', 'package.json'));
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { hashPasswordAsync } = require(join(root, 'functions', 'lib', 'util', 'security.js'));

const args = parseCliArgs();
const siteDir = resolve(args.site ?? join(root, 'build', 'app'));
const outDir = resolve(args.out ?? join(root, 'docs', 'evidence'));
const chromePath = args.chrome ?? process.env.CHROME_PATH ?? (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) {
  throw new Error('Run inside emulators:exec with a demo- project');
}
mkdirSync(outDir, { recursive: true });

// A production build has no emulator branch, so the page would sign in against
// production Firebase: refuse before a single PIN reaches it.
assertEmulatorBuild(siteDir);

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
  pinHash: await hashPasswordAsync(PIN),
  passwordHash: await hashPasswordAsync(PASSWORD),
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

const { server, port } = await startEmulatorSiteServer(siteDir);

const SCREENS = [
  { nav: 'Overview', path: '/staff/dashboard/', root: '.dash .stat', active: '/staff/dashboard/', blush: true },
  { nav: 'Menu', path: '/staff/menu/', root: '.smenu [data-menu-list] .smenu-item', active: '/staff/menu/', blush: true },
  { nav: 'Reports', path: '/staff/analytics/', root: '.rep .rep__main .rcard', active: '/staff/analytics/', blush: true },
  { nav: 'Notes', path: '/staff/notes/', root: '.snotes [data-notes-body] .snotes-card', active: '/staff/notes/', blush: true },
  { nav: 'Payments', path: '/staff/payments/', root: '.spay [data-payments-body]', active: '/staff/payments/', blush: true },
  { nav: 'Live Orders', path: '/staff/kds/', root: '.kds [data-board] [data-list]', active: '/staff/kds/', blush: false },
];

const results = [];
const errors = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
};

const profileDir = mkdtempSync(join(tmpdir(), 'luna-staff-check-'));

const { chrome, browser, debugPort } = await waitForChromeDebugPort({ chromePath, profileDir });
try {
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
    const file = join(outDir, name);
    writeFileSync(file, Buffer.from(data, 'base64'));
    // A screenshot check must prove a real, painted page landed on disk: a
    // decodable PNG of plausible size with many distinct sampled colors.
    // (This used to report PASS unconditionally, so a blank capture passed.)
    let distinctColors = 0;
    let bytes = 0;
    try {
      bytes = statSync(file).size;
      const png = PNG.sync.read(readFileSync(file));
      const seen = new Set();
      for (let i = 0; i < png.data.length && seen.size <= 50; i += 4 * 251) {
        seen.add(`${png.data[i]},${png.data[i + 1]},${png.data[i + 2]}`);
      }
      distinctColors = seen.size;
    } catch {
      distinctColors = 0;
    }
    return { name, bytes, distinctColors };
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
    // state() below reads path/shell/active/title/blush: poll those exact
    // values instead of a fixed settle after the root lands.
    await waitFor(
      `location.pathname === '${screen.path}' && !!document.querySelector('.staff-shell') && document.querySelector('.snav__link.is-active')?.getAttribute('href') === '${screen.active}' && document.title.length > 0 && document.body.classList.contains('staff--blush') === ${screen.blush}`,
    );
    const now = await state();
    const sameDocument = (await evaluate(`performance.timeOrigin`)) === before;
    check(`nav ${screen.nav} renders`, ready && now.path === screen.path && now.shell, JSON.stringify({ path: now.path }));
    check(`nav ${screen.nav} stays in one document`, sameDocument);
    check(`nav ${screen.nav} marks the active link`, now.active === screen.active && now.current === screen.active, JSON.stringify({ active: now.active, current: now.current }));
    check(`nav ${screen.nav} sets the title`, typeof now.title === 'string' && now.title.length > 0, now.title);
    check(`nav ${screen.nav} sets the ground colour`, now.blush === screen.blush, JSON.stringify({ blush: now.blush }));
  }

  // ---- Back and Forward ----
  // Each expected stop is one Back from the previous, walking the SCREENS
  // stack in reverse from the last screen back to Menu.
  const back = [
    { expect: '/staff/payments/', root: '.spay [data-payments-body]' },
    { expect: '/staff/notes/', root: '.snotes [data-notes-body] .snotes-card' },
    { expect: '/staff/analytics/', root: '.rep .rep__main .rcard' },
    { expect: '/staff/menu/', root: '.smenu [data-menu-list] .smenu-item' },
  ];
  for (const b of back) {
    await evaluate(`history.go(-1), true`);
    const ok = await waitFor(`location.pathname === '${b.expect}' && !!document.querySelector('${b.root}')`, 15000);
    check(`back restores ${b.expect}`, ok, JSON.stringify(await state().catch(() => null)));
  }
  await evaluate(`history.go(${back.length}), true`);
  check('forward returns to the board', await waitFor(`location.pathname === '/staff/kds/' && !!document.querySelector('.kds [data-board] .kcol')`, 15000));

  // ---- a cached screen still has its data ----
  await evaluate(`document.querySelector('.snav__link[href="/staff/dashboard/"]').click(), true`);
  await waitFor(`!!document.querySelector('.dash .stat')`);
  const stats = await evaluate(`[...document.querySelectorAll('.stat__value')].map((v) => v.textContent)`);
  check('overview paints numbers from cache', stats.length > 0 && stats.some((v) => v && v !== '₱0'), JSON.stringify(stats));

  // ---- screenshots at the supported viewports ----
  for (const [w, h] of [[320, 720], [390, 844], [768, 1024], [1440, 900]]) {
    await s.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: w < 500 ? 2 : 1, mobile: w < 500 });
    await waitFor(`innerWidth === ${w}`, 10000);
    for (const screen of [{ nav: 'Overview', href: '/staff/dashboard/', root: '.dash .stat' }, { nav: 'Menu', href: '/staff/menu/', root: '.smenu [data-menu-list] .smenu-item' }, { nav: 'Live Orders', href: '/staff/kds/', root: '.kds [data-board] [data-list]' }]) {
      await evaluate(`document.querySelector('.snav__link[href="${screen.href}"]').click(), true`);
      // Wait for the screen's own root (45s budget, as the sign-in wait above)
      // instead of a fixed 900ms settle that can capture a spinner on a slow
      // emulator; keep a short drain so the first paint lands.
      const painted = await waitFor(`!!document.querySelector('${screen.root}')`, 45000);
      check(`screenshot ${screen.nav} paints before capture`, painted, screen.root);
      // One frame drain so the first paint lands before capture.
      await waitFor(`new Promise((r) => requestAnimationFrame(() => r(true)))`);
      const shot = await shoot(`ts-staff-nav-${screen.href.split('/').filter(Boolean).pop()}-${w}.png`);
      check(`screenshot ${shot.name}`, shot.bytes > 2000 && shot.distinctColors > 8, JSON.stringify({ bytes: shot.bytes, distinctColors: shot.distinctColors }));
    }
  }
  await s.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitFor(`innerWidth === 1440`, 10000);

  // ---- no full document loads during the whole run ----
  const endLoads = await evaluate(`performance.getEntriesByType('navigation').length`);
  check('no page reload during navigation', loads === 0 && startLoads === endLoads, JSON.stringify({ documents: loads, startLoads, endLoads }));

  // ---- logout from the nav returns to the kiosk ----
  await evaluate(`document.querySelector('button[data-snav="logout"]').click(), true`);
  check('logout leaves the workspace', await waitFor(`location.pathname === '/'`, 20000));
  check('no console errors', errors.length === 0, JSON.stringify(errors.slice(0, 4)));

  await browser.send('Browser.close').catch(() => {});
} finally {
  await killChromeTree(chrome);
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
