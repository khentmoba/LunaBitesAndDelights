// Manual order fees, end to end: a staff member signs in, puts a fee on a live
// order from the kitchen board, then rings up a walk-in at the POS checkout
// with a fee on it, and both orders carry the fee into Firestore and the board.
//
//   PUBLIC_FIREBASE_EMULATORS=1 npm --prefix app run build
//   npm --prefix functions run build
//   npm run e2e:fees
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, statSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { dirname, join, extname, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { REWRITTEN_TYPES, rewriteEmulatorPorts } from './emulator_ports.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(join(root, 'functions', 'package.json'));
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { hashPassword } = require(join(root, 'functions', 'lib', 'util', 'security.js'));

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, ...v] = a.split('='); return [k.replace(/^--/, ''), v.join('=') || true]; }));
const siteDir = resolve(args.site ?? join(root, 'build', 'app'));
const outDir = resolve(args.out ?? join(root, 'docs', 'evidence'));
const chromePath = args.chrome ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) throw new Error('Run inside emulators:exec with a demo- project');

initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = getFirestore();

const PIN = '246810';
const ORDER_ID = 'e2e-fees-1';
const ORDER_ITEMS = [
  { name: 'S3 – Shawarma Rice', variant: '', price: 99, quantity: 2 },
  { name: 'Milo Craze', variant: 'Oreo', price: 65, quantity: 1 },
];
const FOOD_TOTAL = 263;

await db.doc('staff_accounts/anna').set({ username: 'anna', role: 'staff', pinHash: hashPassword(PIN), passwordHash: hashPassword('kitchen-e2e'), createdAt: new Date() });
const now = new Date();
await db.doc(`orders/${ORDER_ID}`).set({
  orderId: 'LU-E2E-FEE', customerName: 'Ana Reyes', customerPhone: '09171234567', customerAddress: 'Purok 5, Poblacion Magallanes',
  items: ORDER_ITEMS,
  totalAmount: FOOD_TOTAL, fees: [], feesTotal: 0, type: 'Pickup', entryType: 'Kiosk', paymentMethod: 'Cash', paymentStatus: 'NOT PAID', status: 'Pending',
  dateLabel: new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10), timestamp: Timestamp.fromDate(now),
});
for (let i = 0; i < 100 && !(await db.doc(`kds_orders/${ORDER_ID}`).get()).exists; i++) await sleep(100);

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const server = createServer((req, res) => {
  const p = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^[\\/]+/, '');
  let file = join(siteDir, p);
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file) && existsSync(`${file}.html`)) file = `${file}.html`;
  if (!existsSync(file)) { res.writeHead(404); res.end(); return; }
  const ext = extname(file);
  res.writeHead(200, { 'Content-Type': TYPES[ext] ?? 'application/octet-stream' });
  const body = readFileSync(file);
  res.end(REWRITTEN_TYPES.has(ext) ? rewriteEmulatorPorts(body.toString('utf8')) : body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const { r, j } = pending.get(m.id); pending.delete(m.id); m.error ? j(new Error(JSON.stringify(m.error))) : r(m.result); } };
  const send = (method, params = {}) => new Promise((r, j) => { const n = ++id; pending.set(n, { r, j }); ws.send(JSON.stringify({ id: n, method, params })); });
  return { ws, send };
}

const profileDir = mkdtempSync(join(tmpdir(), 'luna-fees-e2e-'));
const debugPort = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(chromePath, ['--headless=new', '--mute-audio', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--hide-scrollbars', '--force-color-profile=srgb', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profileDir}`, 'about:blank'], { stdio: 'ignore' });
const steps = [];
const errors = [];
const step = (name, data) => { steps.push({ step: name, ...data }); console.log(name, JSON.stringify(data)); };

try {
  let version;
  for (let i = 0; i < 80 && !version; i++) { try { version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json(); } catch { await sleep(150); } }
  const browser = await cdp(version.webSocketDebuggerUrl);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const s = await cdp(list.find((p) => p.id === targetId).webSocketDebuggerUrl);
  s.ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(`console.error ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
  });
  await s.send('Page.enable'); await s.send('Runtime.enable');
  // Icon glyphs are private-use characters; drop them from recorded text.
  const clean = (v) => (typeof v === 'string' ? v.replace(/[\uE000-\uF8FF\u{F0000}-\u{FFFFD}]/gu, '').trim() : Array.isArray(v) ? v.map(clean) : v);
  const evaluate = async (expression) => clean((await s.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value);
  const waitFor = async (expression, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await evaluate(expression).catch(() => false)) return Date.now() - t0; await sleep(150); } throw new Error(`timed out waiting for ${expression}`); };
  const shoot = async (name) => { const { data } = await s.send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(outDir, name), Buffer.from(data, 'base64')); return name; };
  const typePin = (pin) => evaluate(`(async () => { for (const d of ${JSON.stringify(pin.split(''))}) { document.querySelector('[data-digit="' + d + '"]').click(); await new Promise((r) => setTimeout(r, 60)); } document.querySelector('[data-submit]').click(); return true; })()`);

  await s.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/staff/` });
  await waitFor(`!!document.querySelector('[data-digit="1"]')`);
  await typePin(PIN);
  try {
    await waitFor(`!!document.querySelector('[data-fee="${ORDER_ID}"]')`);
  } catch (e) {
    step('board never rendered', {
      path: await evaluate(`location.pathname`),
      text: (await evaluate(`document.body.innerText`))?.slice(0, 600),
      cards: await evaluate(`[...document.querySelectorAll('[data-card-id]')].map((c) => c.dataset.cardId)`),
      buttons: await evaluate(`[...document.querySelectorAll('button')].map((b) => b.textContent.trim()).slice(0, 20)`),
      resources: await evaluate(`performance.getEntriesByType('resource').map((r) => r.name).filter((n) => n.includes('127.0.0.1'))`),
      errors,
      screenshot: await shoot('misc-fees-debug.png'),
    });
    throw e;
  }
  await sleep(400);

  // ---- 1. Live order: add a fee from the kitchen board ----
  step('board before', {
    total: await evaluate(`document.querySelector('[data-card-id="${ORDER_ID}"] .kcard__tval').textContent`),
    feeButton: await evaluate(`document.querySelector('[data-fee="${ORDER_ID}"]').textContent.trim()`),
    screenshot: await shoot('misc-fees-kds-before-1440.png'),
  });

  await evaluate(`document.querySelector('[data-fee="${ORDER_ID}"]').click(), true`);
  await waitFor(`!!document.querySelector('.feesheet')`);
  await sleep(250);
  step('fee sheet open', {
    title: await evaluate(`document.querySelector('.feesheet__title').textContent.trim()`),
    subtitle: await evaluate(`document.querySelector('.feesheet__sub').textContent.trim()`),
    chips: await evaluate(`[...document.querySelectorAll('.feesheet__chip')].map((b) => b.dataset.preset)`),
    empty: await evaluate(`document.querySelector('.feesheet__empty')?.textContent.trim() ?? null`),
    total: await evaluate(`document.querySelector('.feesheet__totalamt').textContent`),
    style: await evaluate(`(() => { const d = document.querySelector('dialog.feesheet'); const cs = getComputedStyle(d); return { radius: cs.borderRadius, border: cs.borderTopColor, font: cs.fontFamily.split(',')[0] }; })()`),
    screenshot: await shoot('misc-fees-sheet-empty-1440.png'),
  });

  await evaluate(`[...document.querySelectorAll('.feesheet__chip')].find((b) => b.dataset.preset === 'Lunch box').click(), true`);
  await evaluate(`(() => { const i = document.querySelector('.feesheet [name="amount"]'); i.value = '20'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(200);
  step('fee typed', {
    label: await evaluate(`document.querySelector('.feesheet [name="label"]').value`),
    amount: await evaluate(`document.querySelector('.feesheet [name="amount"]').value`),
    total: await evaluate(`document.querySelector('.feesheet__totalamt').textContent`),
    screenshot: await shoot('misc-fees-sheet-filled-1440.png'),
  });

  await evaluate(`document.querySelector('.feesheet [data-save]').click(), true`);
  await waitFor(`!document.querySelector('.feesheet')`);
  let saved = null;
  for (let i = 0; i < 120; i++) {
    saved = (await db.doc(`orders/${ORDER_ID}`).get()).data();
    if (Array.isArray(saved?.fees) && saved.fees.length === 1) break;
    await sleep(150);
  }
  await waitFor(`!!document.querySelector('[data-card-id="${ORDER_ID}"] .kfee')`);
  await sleep(400);
  const mirror = (await db.doc(`kds_orders/${ORDER_ID}`).get()).data();
  step('fee saved on the live order', {
    orderFees: saved?.fees,
    orderFeesTotal: saved?.feesTotal,
    orderTotal: saved?.totalAmount,
    mirrorFees: mirror?.fees,
    mirrorTotal: mirror?.total,
    cardFee: await evaluate(`document.querySelector('[data-card-id="${ORDER_ID}"] .kfee').textContent.trim()`),
    cardTotal: await evaluate(`document.querySelector('[data-card-id="${ORDER_ID}"] .kcard__tval').textContent`),
    collectPill: await evaluate(`document.querySelector('[data-card-id="${ORDER_ID}"] .kpill--collect').textContent.trim()`),
    feeButton: await evaluate(`document.querySelector('[data-fee="${ORDER_ID}"]').textContent.trim()`),
    snack: await evaluate(`document.querySelector('.snack')?.textContent.trim() ?? null`),
    screenshot: await shoot('misc-fees-kds-after-1440.png'),
  });

  // The same card on the tablet viewport the kitchen actually uses.
  await s.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(700);
  step('board narrow', { screenshot: await shoot('misc-fees-kds-after-390.png') });
  await s.send('Emulation.setDeviceMetricsOverride', { width: 768, height: 1024, deviceScaleFactor: 1, mobile: false });
  await sleep(600);
  step('board tablet', { screenshot: await shoot('misc-fees-kds-after-768.png') });
  await s.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(300);

  // ---- 2. POS walk-in: a fee on a new order ----
  await s.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/kiosk/menu` });
  await waitFor(`document.readyState === 'complete'`);
  await sleep(500);
  await evaluate(`(() => {
    sessionStorage.setItem('luna.cart', JSON.stringify([
      { id: 'pos-1', name: 'S3 – Shawarma Rice', emoji: '', imageUrl: 'images/sulit_shawarma.webp', variant: '', price: 99, quantity: 1 },
      { id: 'pos-2', name: 'Purple Taro', emoji: '', imageUrl: 'images/purple_taro.webp', variant: '', price: 39, quantity: 1 },
    ]));
    sessionStorage.removeItem('luna.checkout');
    return true;
  })()`);
  await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/kiosk/checkout` });
  await waitFor(`document.readyState === 'complete'`);
  await waitFor(`!!document.querySelector('[data-add-fee]') && !document.querySelector('[data-add-fee]').hidden`);
  await sleep(400);
  step('pos checkout', {
    title: await evaluate(`document.querySelector('.co-title').textContent`),
    total: await evaluate(`document.querySelector('[data-total]').textContent`),
    feeButton: await evaluate(`document.querySelector('[data-fee-label]').textContent`),
    screenshot: await shoot('misc-fees-pos-before-390.png'),
  });

  await evaluate(`document.querySelector('[data-add-fee]').click(), true`);
  await waitFor(`!!document.querySelector('.feesheet')`);
  // Typed the way a person writes a whole peso amount: '.00' must read as 30, not 3000.
  await evaluate(`(() => { const l = document.querySelector('.feesheet [name="label"]'); l.value = 'Delivery fee'; l.dispatchEvent(new Event('input', { bubbles: true })); const a = document.querySelector('.feesheet [name="amount"]'); a.value = '30.00'; a.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(200);
  const typedTotal = await evaluate(`document.querySelector('.feesheet__totalamt').textContent`);
  const sheetShot = await shoot('misc-fees-pos-sheet-390.png');
  await evaluate(`document.querySelector('.feesheet [data-save]').click(), true`);
  await waitFor(`!document.querySelector('.feesheet')`);
  await sleep(400);
  const posMobileShot = await shoot('misc-fees-pos-after-390.png');
  await s.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  step('pos fee added', {
    typedTotal,
    feeRows: await evaluate(`[...document.querySelectorAll('.co-fees__row')].map((r) => r.textContent.trim())`),
    total: await evaluate(`document.querySelector('[data-total]').textContent`),
    feeButton: await evaluate(`document.querySelector('[data-fee-label]').textContent`),
    screenshot: await shoot('misc-fees-pos-after-1440.png'),
    sheetScreenshot: sheetShot,
    mobileScreenshot: posMobileShot,
  });
  await s.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(400);

  // A staff member reloading the POS checkout keeps their fees. The first
  // restore() runs while the staff role is still unknown, so this run types into
  // the name field during that window: any persist() there would write a wiped
  // fee list back to sessionStorage and the fees would be gone after the role
  // resolves. That is the regression this step guards.
  const preStaffTyping = await s.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.__feesPreStaffTyping = 0;
      const timer = setInterval(() => {
        const input = document.querySelector('[data-form] input[name="name"]');
        const button = document.querySelector('[data-add-fee]');
        if (!input) return;
        if (button && !button.hidden) { clearInterval(timer); return; }
        input.value = 'POS';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        window.__feesPreStaffTyping += 1;
      }, 20);
      setTimeout(() => clearInterval(timer), 15000);
    })();`,
  });
  await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/kiosk/checkout` });
  await waitFor(`document.readyState === 'complete'`);
  await waitFor(`!!document.querySelector('[data-add-fee]') && !document.querySelector('[data-add-fee]').hidden`);
  await sleep(600);
  const preStaffPersists = await evaluate(`window.__feesPreStaffTyping ?? 0`);
  await s.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: preStaffTyping.identifier });
  // Put the name back so the order carries the POS default, not the test typing.
  await evaluate(`(() => { const input = document.querySelector('[data-form] input[name="name"]'); input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(300);
  step('pos fees survive a reload', {
    preStaffPersists,
    feeRows: await evaluate(`document.querySelectorAll('.co-fees__row').length`),
    total: await evaluate(`document.querySelector('[data-total]').textContent`),
    feeButton: await evaluate(`document.querySelector('[data-fee-label]').textContent`),
  });

  await evaluate(`document.querySelector('[data-confirm]').click(), true`);
  try {
    await waitFor(`location.pathname.startsWith('/kiosk/receipt')`, 30000);
  } catch (e) {
    step('pos order never reached the receipt', {
      path: await evaluate(`location.pathname`),
      snack: await evaluate(`document.querySelector('.snack')?.textContent.trim() ?? null`),
      confirm: await evaluate(`document.querySelector('[data-confirm]')?.textContent.trim() ?? null`),
      total: await evaluate(`document.querySelector('[data-total]')?.textContent ?? null`),
      receiptRaw: await evaluate(`sessionStorage.getItem('luna.receipt')`),
      errors,
      screenshot: await shoot('misc-fees-debug.png'),
    });
    throw e;
  }
  await waitFor(`!!document.querySelector('.rc-fee-row')`);
  await sleep(500);
  const orderNumber = await evaluate(`document.querySelector('[data-number]').textContent.replace(/^ORDER # /, '')`);
  const placed = await db.collection('orders').where('orderId', '==', orderNumber).limit(1).get();
  const created = placed.empty ? null : { id: placed.docs[0].id, ...placed.docs[0].data() };
  step('pos order placed', {
    orderId: created?.orderId,
    type: created?.type,
    entryType: created?.entryType,
    items: (created?.items ?? []).map((i) => `${i.quantity}x ${i.name}`),
    fees: created?.fees,
    feesTotal: created?.feesTotal,
    totalAmount: created?.totalAmount,
    receiptFees: await evaluate(`[...document.querySelectorAll('.rc-fee-row')].map((r) => r.textContent.trim())`),
    receiptTotal: await evaluate(`document.querySelector('[data-total]').textContent`),
    screenshot: await shoot('misc-fees-receipt-390.png'),
  });

  // ---- 3. The POS draft must not follow the tablet into a shopper's session ----
  // Leave a saved POS draft with a fee on the origin, drop the staff session, then
  // load the same checkout the way a walk-in customer would find it.
  await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/kiosk/cart` });
  await waitFor(`document.readyState === 'complete'`);
  await evaluate(`(() => {
    sessionStorage.setItem('luna.cart', JSON.stringify([
      { id: 'pos-1', name: 'S3 – Shawarma Rice', emoji: '', imageUrl: 'images/sulit_shawarma.webp', variant: '', price: 99, quantity: 1 },
      { id: 'pos-2', name: 'Purple Taro', emoji: '', imageUrl: 'images/purple_taro.webp', variant: '', price: 39, quantity: 1 },
    ]));
    sessionStorage.setItem('luna.checkout', JSON.stringify({ name: '', phone: '', address: '', orderType: 'Walk-In', paymentMethod: 'Cash', lat: 0, lng: 0, pinned: false, distance: 0, pendingDocId: null, pendingNumber: null, fees: [{ label: 'Delivery fee', amount: 30 }] }));
    return true;
  })()`);
  const dropped = await evaluate(`new Promise((ok) => { const r = indexedDB.deleteDatabase('firebaseLocalStorageDb'); r.onsuccess = () => ok(true); r.onerror = () => ok(false); r.onblocked = () => ok(false); })`);
  await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/kiosk/checkout` });
  await waitFor(`document.readyState === 'complete'`);
  await sleep(900);
  step('pos draft without a staff session', {
    staffSessionDropped: dropped,
    feeRows: await evaluate(`document.querySelectorAll('.co-fees__row').length`),
    feeListHidden: await evaluate(`document.querySelector('[data-fees]').hidden`),
    feeButtonHidden: await evaluate(`document.querySelector('[data-add-fee]').hidden`),
    total: await evaluate(`document.querySelector('[data-total]').textContent`),
    screenshot: await shoot('misc-fees-pos-no-staff-390.png'),
  });

  await browser.send('Browser.close').catch(() => {});
} finally {
  chrome.kill();
  server.close();
  await sleep(500);
  try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
}

writeFileSync(join(outDir, 'misc-fees-e2e.json'), JSON.stringify({ steps, errors }, null, 2) + '\n');
const live = steps.find((x) => x.step === 'fee saved on the live order');
const added = steps.find((x) => x.step === 'pos fee added');
const pos = steps.find((x) => x.step === 'pos order placed');
const sheet = steps.find((x) => x.step === 'fee sheet open');
const shopper = steps.find((x) => x.step === 'pos draft without a staff session');
const reload = steps.find((x) => x.step === 'pos fees survive a reload');
const ok = live?.orderFeesTotal === 20
  && live?.orderTotal === FOOD_TOTAL + 20
  && live?.mirrorTotal === FOOD_TOTAL + 20
  && sheet?.style?.radius === '8px'
  && added?.typedTotal === '₱168'
  && added?.total === '₱168'
  && reload?.preStaffPersists > 0
  && reload?.feeRows === 1
  && reload?.total === '₱168'
  && pos?.feesTotal === 30
  && pos?.totalAmount === 138 + 30
  && shopper?.staffSessionDropped === true
  && shopper?.feeRows === 0
  && shopper?.feeListHidden === true
  && shopper?.feeButtonHidden === true
  && shopper?.total === '₱138'
  && errors.length === 0;
if (!ok) { console.error('fees e2e failed', errors); process.exit(1); }
