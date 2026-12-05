// Headless staff navigation probe.
//
// Serves build/app/ with the real firebase.json cache rules, signs a staff
// member in through the Auth/Functions emulators, then clicks the staff nav
// and records what a click actually costs:
//
//   blankMs   click -> the destination shell (nav + screen root) is in the DOM
//   contentMs click -> the destination screen has painted its content
//   docs      full document loads triggered by the click (1 = a page reload)
//   bytes     encoded bytes fetched after the click
//   blank     samples where #app had no children (a white screen)
//
//   PUBLIC_FIREBASE_EMULATORS=1 npm run build --prefix app
//   npm run build --prefix functions
//   npm run perf:staff-nav
//
// --label=<name>, --repeats=<n>, --site=<dir>, --net=slow4g and --cpu=<n> work
// when the script is started directly, e.g. for a baseline build.
//
// Chrome runs --headless=new with audio muted; no window is opened and the
// browser is killed before the process exits.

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
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { hashPassword } = require(join(root, 'functions', 'lib', 'util', 'security.js'));

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.split('=');
    return [k.replace(/^--/, ''), v.join('=') || true];
  }),
);
const label = args.label ?? 'after';
const siteDir = resolve(args.site ?? join(root, 'build', 'app'));
const outDir = resolve(args.out ?? join(root, 'docs', 'evidence'));
const outFile = resolve(args.file ?? join(outDir, `staff-nav-${label}.json`));
const chromePath = args.chrome ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const repeats = Number(args.repeats ?? 3);
const cpuRate = Number(args.cpu ?? 1);
const NET = {
  off: null,
  slow3g: { latency: 400, downloadThroughput: (400 * 1000) / 8, uploadThroughput: (400 * 1000) / 8 },
  slow4g: { latency: 150, downloadThroughput: (1.6 * 1000 * 1000) / 8, uploadThroughput: (750 * 1000) / 8 },
  fast4g: { latency: 60, downloadThroughput: (9 * 1000 * 1000) / 8, uploadThroughput: (1.5 * 1000 * 1000) / 8 },
};
const netProfile = String(args.net ?? 'off');
if (!(netProfile in NET)) throw new Error(`Unknown --net=${netProfile}; use ${Object.keys(NET).join('|')}`);
const netConditions = NET[netProfile];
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
if (!existsSync(siteDir)) throw new Error(`No built site at ${siteDir}: pass --site=<dir> or build first`);

initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = getFirestore();

const PIN = '246810';

/** Prior runs (and the e2e's deliberate wrong PIN) leave sign-in lockouts behind. */
for (const collection of ['login_attempts', 'rate_limits']) {
  const snap = await db.collection(collection).get();
  await Promise.all(snap.docs.map((doc) => doc.ref.delete()));
}
await db.doc('staff_accounts/anna').set({
  username: 'anna',
  role: 'staff',
  pinHash: hashPassword(PIN),
  passwordHash: hashPassword('kitchen-probe'),
  createdAt: new Date(),
});
const now = new Date();
const orderId = 'probe-order-1';
await db.doc(`orders/${orderId}`).set({
  orderId: 'LU-PROBE-001',
  customerName: 'Ana Reyes',
  customerPhone: '09171234567',
  customerAddress: 'Purok 5, Poblacion Magallanes',
  items: [
    { name: 'S3 – Shawarma Rice', variant: '', price: 99, quantity: 2 },
    { name: 'Milo Craze', variant: 'Oreo', price: 65, quantity: 1 },
  ],
  totalAmount: 263,
  type: 'Pickup',
  entryType: 'Kiosk',
  paymentMethod: 'Cash',
  paymentStatus: 'NOT PAID',
  status: 'Pending',
  dateLabel: new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10),
  timestamp: Timestamp.fromDate(now),
});
for (let i = 0; i < 100 && !(await db.doc(`kds_orders/${orderId}`).get()).exists; i += 1) await sleep(100);

for (let i = 0; i < 3; i += 1) {
  await db.doc(`customer_feedback/probe-note-${i}`).set({
    category: ['bug', 'idea', 'menu'][i],
    message: `Probe note ${i + 1}: the kitchen tablet scroll stutters on the board.`,
    contact: 'Ana Reyes',
    page: '/kiosk/menu',
    orderNumber: i === 0 ? 'LU-PROBE-001' : '',
    viewport: '390x844',
    status: 'open',
    telegramSent: false,
    createdAt: new Date(now.getTime() - i * 60_000),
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

/** The firebase.json cache headers that matter for a staff navigation. */
function cacheFor(pathname) {
  if (pathname.startsWith('/_astro/')) return 'public, max-age=31536000, immutable';
  if (pathname.endsWith('.woff2')) return 'public, max-age=2592000';
  if (/\.(webp|avif|png|jpg|jpeg|svg|ico)$/.test(pathname)) return 'public, max-age=86400';
  return 'no-cache';
}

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
  res.writeHead(200, {
    'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': cacheFor(pathname),
  });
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
  return { ws, send, on: (fn) => (listeners.add(fn), () => listeners.delete(fn)) };
}

// Each staff destination: the nav label to click and the selector its content
// paints. `blankMs` uses the shell, `contentMs` uses the screen body.
const DESTINATIONS = [
  { name: 'Overview', path: '/staff/dashboard', content: '.dash .stat' },
  { name: 'Menu', path: '/staff/menu', content: '.smenu [data-menu-list] .smenu-item' },
  { name: 'Reports', path: '/staff/analytics', content: '.rep .rep__main .rcard' },
  { name: 'Notes', path: '/staff/notes', content: '.snotes [data-notes-body] .snotes-card' },
  { name: 'Live Orders', path: '/staff/kds', content: '.kds [data-board] .kcol' },
];

const profileDir = mkdtempSync(join(tmpdir(), 'luna-staff-nav-'));
const debugPort = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--hide-scrollbars',
    '--force-color-profile=srgb',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const errors = [];
const runs = [];
let browser;
try {
  let version;
  for (let i = 0; i < 80 && !version; i += 1) {
    try {
      version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
    } catch {
      await sleep(150);
    }
  }
  browser = await cdp(version.webSocketDebuggerUrl);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const s = await cdp(list.find((p) => p.id === targetId).webSocketDebuggerUrl);
  s.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push(`console.error ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    }
  });

  await s.send('Page.enable');
  await s.send('Runtime.enable');
  await s.send('Network.enable');
  await s.send('Performance.enable');
  await s.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  if (netConditions) await s.send('Network.emulateNetworkConditions', { offline: false, connectionType: 'cellular4g', ...netConditions });
  if (cpuRate > 1) await s.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });

  const evaluate = async (expression) => {
    const out = await s.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.text ?? 'evaluate failed');
    return out.result.value;
  };
  const waitFor = async (expression, ms = 30000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await evaluate(expression).catch(() => false)) return Date.now() - t0;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${expression}`);
  };

  // ---- sign in ----
  await s.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__probeFetch = []; (() => { const f = window.fetch; window.fetch = async (...a) => { const r = await f(...a); try { if (String(a[0]).includes('verifyStaff')) { const c = r.clone(); window.__probeFetch.push({ url: String(a[0]), status: r.status, body: await c.text() }); } } catch {} return r; }; })();`,
  });
  await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/staff/` });
  try {
    await waitFor(`!!document.querySelector('[data-digit="1"]')`);
  } catch {
    const state = await evaluate(
      `({ path: location.pathname, ready: document.readyState, body: document.body.className, app: document.getElementById('app')?.innerHTML?.slice(0, 200) ?? null })`,
    ).catch(() => null);
    throw new Error(`sign-in gate never rendered: ${JSON.stringify(state)} ${JSON.stringify(errors.slice(0, 3))}`);
  }
  await evaluate(
    `(async () => { for (const d of ${JSON.stringify(PIN.split(''))}) { document.querySelector('[data-digit="' + d + '"]').click(); await new Promise((r) => setTimeout(r, 60)); } document.querySelector('[data-submit]').click(); return true; })()`,
  );
  try {
    await waitFor(`!!document.querySelector('.kds [data-board]')`);
  } catch (e) {
    const state = await evaluate(
      `({ path: location.pathname, err: document.querySelector('.login__error')?.textContent.trim() ?? null, snack: document.querySelector('.snack')?.textContent.trim() ?? null, hasKeypad: !!document.querySelector('[data-digit]'), calls: window.__probeFetch ?? [] })`,
    ).catch(() => null);
    throw new Error(`sign-in failed: ${JSON.stringify(state)} ${JSON.stringify(errors.slice(0, 3))}`);
  }
  await sleep(1200);

  // ---- measure ----
  let bytes = 0;
  let docs = 0;
  s.on((m) => {
    if (m.method === 'Network.responseReceived') {
      bytes += m.params.response.encodedDataLength ?? 0;
      if (m.params.type === 'Document') docs += 1;
    }
  });

  async function measureNav(d, phase, round) {
    bytes = 0;
    docs = 0;
    // Stamp the click in sessionStorage so the timer survives a full reload.
    await evaluate(`sessionStorage.setItem('probe:t0', String(Date.now())), true`);
    const clicked = await evaluate(
      `(() => { const a = document.querySelector('.snav__link[href="${d.path}"]'); if (!a) return false; a.click(); return true; })()`,
    );
    if (!clicked) throw new Error(`no nav link for ${d.path}`);

    let blankMs = null;
    let contentMs = null;
    let blankSamples = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 30000 && contentMs === null) {
      const state = await evaluate(
        `(() => { const shell = !!document.querySelector('.staff-shell'); return { shell, content: !!document.querySelector('${d.content}') }; })()`,
      ).catch(() => null);
      if (state === null || !state.shell) blankSamples += 1;
      else if (blankMs === null) blankMs = Date.now() - t0;
      if (state?.content && contentMs === null) contentMs = Date.now() - t0;
      if (contentMs === null) await sleep(16);
    }
    await sleep(120);
    const run = { phase, round, destination: d.name, path: d.path, blankMs, contentMs, blankSamples, documents: docs, bytes };
    runs.push(run);
    console.log(
      `${phase.padEnd(4)} ${String(round).padStart(2)} ${d.name.padEnd(12)} blank ${String(blankMs).padStart(5)}ms  content ${String(contentMs).padStart(5)}ms  docs ${docs}  bytes ${String(bytes).padStart(7)}  blankSamples ${blankSamples}`,
    );
    return run;
  }

  const gotoBoard = async () => {
    await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/staff/kds` });
    await waitFor(`!!document.querySelector('.kds [data-board]')`);
    await sleep(900);
  };

  // A signed-in reload: what a tablet pays to reopen the board. Measured before
  // any of this run's module caching, so it is the honest cold start.
  for (let i = 0; i < 3; i += 1) {
    await sleep(400);
    const t0 = Date.now();
    await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/staff/kds` });
    const boardMs = await waitFor(`!!document.querySelector('.kds [data-board]')`).catch(() => null);
    const total = Date.now() - t0;
    runs.push({ phase: 'boot', round: i + 1, destination: 'Live Orders', path: '/staff/kds', blankMs: null, contentMs: total, blankSamples: 0, documents: 1, bytes: 0, boardMs });
    console.log(`boot  ${String(i + 1).padStart(2)} reload       navigate->board ${String(total).padStart(5)}ms`);
  }
  await gotoBoard();

  // ---- cold: the first click into each destination this session ----
  const here = await evaluate(`location.pathname`);
  for (const d of DESTINATIONS) {
    if (d.path === here) continue;
    await measureNav(d, 'cold', 1);
  }

  // ---- warm: repeat clicks, the way a shift actually moves ----
  for (let round = 0; round < repeats; round += 1) {
    await gotoBoard();
    for (const d of DESTINATIONS) {
      if (d.path === '/staff/kds') continue;
      await measureNav(d, 'warm', round + 1);
    }
  }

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

const median = (values) => {
  const sorted = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

const summary = {};
for (const phase of ['boot', 'cold', 'warm']) {
  summary[phase] = DESTINATIONS.map((d) => {
    const rows = runs.filter((r) => r.phase === phase && r.path === d.path);
    return {
      destination: d.name,
      blankMs: median(rows.map((r) => r.blankMs)),
      contentMs: median(rows.map((r) => r.contentMs)),
      documents: median(rows.map((r) => r.documents)),
      bytes: median(rows.map((r) => r.bytes)),
      blankSamples: median(rows.map((r) => r.blankSamples)),
      samples: rows.length,
    };
  }).filter((row) => row.samples > 0);
}

writeFileSync(outFile, `${JSON.stringify({ label, net: netProfile, cpu: cpuRate, runs, summary, errors }, null, 2)}\n`);
console.log('');
console.log(`staff nav ${label} (net ${netProfile}, cpu x${cpuRate})`);
for (const phase of ['boot', 'cold', 'warm']) {
  const rows = summary[phase];
  if (!rows.length) continue;
  console.log(`  ${phase}:`);
  for (const row of rows) {
    console.log(
      `    ${row.destination.padEnd(12)} blank ${String(row.blankMs).padStart(5)}ms  content ${String(row.contentMs).padStart(5)}ms  docs ${row.documents}  bytes ${String(row.bytes).padStart(7)}  blankSamples ${row.blankSamples}`,
    );
  }
  console.log(`    ${'median'.padEnd(12)} blank ${median(rows.map((r) => r.blankMs))}ms  content ${median(rows.map((r) => r.contentMs))}ms`);
}
console.log(`  written to ${outFile}`);
if (errors.length) console.error('page errors:', errors.slice(0, 5));
