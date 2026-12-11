// End-to-end staff shift: in headless muted Chrome a staff member types a
// wrong PIN, then the right one, on /staff/. verifyStaff on the Functions
// emulator checks the scrypt hash and mints the custom token, the kitchen
// display opens, and START PREPARING then MARK AS READY move a real order
// through updateOrderStatus. The dashboard then reads today's numbers.
//
//   PUBLIC_FIREBASE_EMULATORS=1 npm run build --prefix app
//   npm run build --prefix functions
//   cd functions && npx firebase-tools emulators:exec --project demo-lunaexpress \
//     --only auth,firestore,functions "node ../tool/parity/staff_e2e.mjs --out=../docs/evidence"
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { connectCdp as cdp, killChromeTree, parseCliArgs, startEmulatorSiteServer, waitForChromeDebugPort } from './cdp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(join(root, 'functions', 'package.json'));
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { hashPasswordAsync } = require(join(root, 'functions', 'lib', 'util', 'security.js'));

const args = parseCliArgs();
const siteDir = resolve(args.site ?? join(root, 'build', 'app'));
const outDir = resolve(args.out ?? join(root, 'docs', 'evidence'));
mkdirSync(outDir, { recursive: true });
const chromePath = args.chrome ?? process.env.CHROME_PATH ?? (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) throw new Error('Run inside emulators:exec with a demo- project');

initializeApp({ projectId: process.env.GCLOUD_PROJECT });
const db = getFirestore();

const PIN = '246810';
const ORDER_ID = 'e2e-staff-1';
await db.doc('staff_accounts/anna').set({ username: 'anna', role: 'staff', pinHash: await hashPasswordAsync(PIN), passwordHash: await hashPasswordAsync('kitchen-e2e'), createdAt: new Date() });
const now = new Date();
await db.doc(`orders/${ORDER_ID}`).set({
  orderId: 'LU-E2E-001', customerName: 'Ana Reyes', customerPhone: '09171234567', customerAddress: 'Purok 5, Poblacion Magallanes',
  items: [{ name: 'S3 – Shawarma Rice', variant: '', price: 99, quantity: 2 }, { name: 'Milo Dinosaur', variant: '', price: 65, quantity: 1 }],
  totalAmount: 263, type: 'Pickup', entryType: 'Kiosk', paymentMethod: 'Cash', paymentStatus: 'NOT PAID', status: 'Pending',
  dateLabel: new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10), timestamp: Timestamp.fromDate(now),
});
for (let i = 0; i < 100 && !(await db.doc(`kds_orders/${ORDER_ID}`).get()).exists; i++) await sleep(100);
// One OPEN payment exception so the dashboard queue and resolve flow are
// exercised end to end (verified money that could not attach to an order).
await db.doc('paymentExceptions/cs_e2e_exc_1').set({
  sessionId: 'cs_e2e_exc_1', paymentId: 'pay_e2e_1', orderDocId: 'ord_missing',
  referenceNumber: 'LU-E2E-EXC', paidCentavos: 9900, expectedCentavos: 12000,
  reason: 'amount_mismatch', source: 'webhook', status: 'OPEN',
  lastSeenAt: new Date().toISOString(), expireAt: Timestamp.fromMillis(Date.now() + 180 * 24 * 3600_000),
});

// Seeded payment exception so the Payments screen has something to render:
// a verified GCash payment that could not attach to any order.
await db.doc('paymentExceptions/cs_e2e_exception').set({
  sessionId: 'cs_e2e_exception', paymentId: 'pay_e2e_1', orderDocId: '', referenceNumber: 'PAYE2E001',
  paidCentavos: 26300, expectedCentavos: 25000, reason: 'Amount mismatch: paid ₱263.00, expected ₱250.00',
  source: 'webhook', status: 'OPEN', lastSeenAt: new Date().toISOString(),
  expireAt: Timestamp.fromDate(new Date(Date.now() + 180 * 86400_000)),
});

const { server, port } = await startEmulatorSiteServer(siteDir);

const profileDir = mkdtempSync(join(tmpdir(), 'luna-staff-e2e-'));
const steps = [];
const errors = [];
const step = (name, data) => { steps.push({ step: name, ...data }); console.log(name, JSON.stringify(data)); };
const { chrome, browser, debugPort } = await waitForChromeDebugPort({ chromePath, profileDir });
try {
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

  await typePin('1111');
  await waitFor(`!!document.querySelector('.login__error')`);
  step('wrong PIN', { error: await evaluate(`document.querySelector('.login__error').textContent.trim()`), stillOnLogin: await evaluate(`!!document.querySelector('[data-digit]')`) });

  await typePin(PIN);
  const ms = await waitFor(`!!document.querySelector('.kact[data-id="${ORDER_ID}"]')`);
  const user = await getAuth().getUser('staff_anna');
  // The role claim rides in the custom token verifyStaff minted: read it from
  // the ID token the Auth SDK saved in IndexedDB.
  const tokenRole = await evaluate(`new Promise((ok) => { const o = indexedDB.open('firebaseLocalStorageDb'); o.onsuccess = () => { const q = o.result.transaction('firebaseLocalStorage').objectStore('firebaseLocalStorage').getAll(); q.onsuccess = () => { const row = q.result.find((r) => r.value?.uid === 'staff_anna'); const jwt = row?.value.stsTokenManager.accessToken ?? ''; try { ok(JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).role ?? null); } catch { ok(null); } }; }; o.onerror = () => ok(null); })`);
  step('right PIN', {
    reachedKdsMs: ms,
    snack: await evaluate(`document.querySelector('.snack')?.textContent.trim() ?? null`),
    authUser: { uid: user.uid, tokenRole },
    login: await shoot('ts-staff-e2e-kds-pending-1440.png'),
  });

  for (const [label, to] of [['START PREPARING', 'Preparing'], ['MARK AS READY', 'Ready']]) {
    const btn = await evaluate(`(() => { const b = document.querySelector('.kact[data-id="${ORDER_ID}"]'); const t = b.textContent.trim(); b.click(); return t; })()`);
    let saved;
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) { saved = (await db.doc(`orders/${ORDER_ID}`).get()).data().status; if (saved === to) break; await sleep(150); }
    await waitFor(`!!document.querySelector('.kact[data-id="${ORDER_ID}"]') && !document.querySelector('.kact[data-id="${ORDER_ID}"]').disabled && document.querySelector('.kact[data-id="${ORDER_ID}"]').textContent.trim() !== ${JSON.stringify(btn)}`);
    // The step below reads the board's snack line; wait for it to land
    // instead of a fixed settle after the button update.
    await waitFor(`!!document.querySelector('.snack')`);
    step(`tap ${label}`, {
      button: btn, expected: label, savedStatus: saved, mirrorStatus: (await db.doc(`kds_orders/${ORDER_ID}`).get()).data()?.status,
      nextButton: await evaluate(`document.querySelector('.kact[data-id="${ORDER_ID}"]').textContent.trim()`),
      snack: await evaluate(`document.querySelector('.snack')?.textContent.trim() ?? null`),
    });
  }
  step('board after', { screenshot: await shoot('ts-staff-e2e-kds-ready-1440.png') });

  // The same board on the tablet-sized viewport the kitchen actually uses.
  await s.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await waitFor(`innerWidth === 390`);
  await evaluate(`(() => { const t = document.querySelector('[data-tab="2"]'); if (t) t.click(); return true; })()`);
  await waitFor(`!!document.querySelector('.ktabs') && !document.querySelector('.kcol')`);
  step('board narrow', {
    screenshot: await shoot('ts-staff-e2e-kds-ready-390.png'),
    tabbed: await evaluate(`!!document.querySelector('.ktabs') && !document.querySelector('.kcol')`),
    cards: await evaluate(`[...document.querySelectorAll('.kact')].map((b) => b.dataset.id)`),
  });
  await s.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitFor(`innerWidth === 1440`);

  await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/staff/dashboard` });
  await waitFor(`[...document.querySelectorAll('.stat__value')].some((v) => v.textContent !== '₱0' && v.textContent !== '0')`);
  // The step below also reads the welcome line and recent tiles — wait for
  // those to paint instead of a fixed settle after the stats guard.
  await waitFor(`!!document.querySelector('.dhead__hi') && !!document.querySelector('.otile__num')`);
  step('dashboard', {
    stats: await evaluate(`[...document.querySelectorAll('.stat')].map((c) => c.querySelector('.stat__label').textContent + ': ' + c.querySelector('.stat__value').textContent)`),
    welcome: await evaluate(`document.querySelector('.dhead__hi')?.textContent`),
    recent: await evaluate(`[...document.querySelectorAll('.otile__num')].map((n) => n.textContent)`),
    screenshot: await shoot('ts-staff-e2e-dashboard-1440.png'),
  });
  await waitFor(`[...document.querySelectorAll('.pexception__line')].some((el) => el.textContent.includes('amount_mismatch'))`);
  await evaluate(`document.querySelector('.pexception')?.scrollIntoView({ block: 'center' }), true`);
  await waitFor(`document.querySelector('.pexception')?.getBoundingClientRect().top >= -window.innerHeight && document.querySelector('.pexception')?.getBoundingClientRect().bottom <= window.innerHeight * 2`);
  step('payment exception', {
    line: await evaluate(`document.querySelector('.pexception__line')?.textContent.trim()`),
    screenshot: await shoot('ts-staff-e2e-payment-exception-1440.png'),
  });
  // The tile the script just waited for is the amount_mismatch one
  // (cs_e2e_exc_1); click ITS resolve button, not whichever tile is first
  // (the Payments screen seed is also OPEN and may sort above it).
  await evaluate(`(() => { const btn = [...document.querySelectorAll('button[data-act="resolve-exception"]')].find((b) => b.closest('.pexception')?.querySelector('.pexception__line')?.textContent.includes('amount_mismatch')); (btn ?? document.querySelector('button[data-act="resolve-exception"]'))?.click(); return true; })()`);
  {
    const t0 = Date.now();
    let saved;
    while (Date.now() - t0 < 20000) {
      saved = (await db.doc('paymentExceptions/cs_e2e_exc_1').get()).data()?.status;
      if (saved === 'RESOLVED') break;
      await sleep(200);
    }
    if (saved !== 'RESOLVED') throw new Error(`payment exception resolve did not persist (status=${saved})`);
  }
  step('payment exception resolved', {
    savedStatus: (await db.doc('paymentExceptions/cs_e2e_exc_1').get()).data()?.status,
    cardGone: await evaluate(`!document.querySelector('.pexception')`),
  });
  // Payments screen: the seeded OPEN exception must render with its amounts.
  // SPA navigation (no document reload — the session must survive), with a
  // generous wait: on a loaded CI emulator the lazy chunk plus the callable
  // can take longer than the default 20s.
  await evaluate(`document.querySelector('.snav__link[href="/staff/payments/"]')?.click(), true`);
  await waitFor(`!!document.querySelector('.spay-card') || !!document.querySelector('[data-act="refresh"]')`, 45000);
  await waitFor(`!!document.querySelector('.spay-card')`, 45000);
  // Cards paint over two frames; wait for content, not a fixed settle.
  await waitFor(`[...document.querySelectorAll('.spay-card')].every((c) => c.textContent.trim().length > 0)`);
  step('payments', {
    cards: await evaluate(`[...document.querySelectorAll('.spay-card')].map((c) => c.textContent.replace(/\\s+/g, ' ').trim())`),
    screenshot: await shoot('ts-staff-e2e-payments-1440.png'),
  });
  await s.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await waitFor(`innerWidth === 390`);
  step('payments narrow', { screenshot: await shoot('ts-staff-e2e-payments-390.png') });
  await s.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitFor(`innerWidth === 1440`);

  // Logout must clear the Auth row before leaving, or the kiosk still sees staff.
  await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/staff/dashboard/` });
  await waitFor(`!!document.querySelector('.dhead__logout')`);
  await evaluate(`document.querySelector('.dhead__logout').click(), true`);
  await waitFor(`location.pathname === '/'`);
  await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/kiosk/menu` });
  await waitFor(`document.readyState === 'complete'`);
  // The step below reads the kiosk ORDERS-button state; poll that exact
  // element instead of a fixed settle after load.
  await waitFor(`!!document.querySelector('a.orders[data-staff]')`);
  step('logout', {
    landedOn: '/',
    staffRowsLeft: await evaluate(`new Promise((ok) => { const o = indexedDB.open('firebaseLocalStorageDb'); o.onsuccess = () => { const db = o.result; if (!db.objectStoreNames.contains('firebaseLocalStorage')) { ok(0); return; } const q = db.transaction('firebaseLocalStorage').objectStore('firebaseLocalStorage').getAll(); q.onsuccess = () => ok(q.result.filter((r) => String(r.value?.uid ?? '').startsWith('staff_')).length); }; o.onerror = () => ok(-1); })`),
    kioskOrdersButtonHidden: await evaluate(`document.querySelector('a.orders[data-staff]')?.hidden ?? null`),
  });
  await browser.send('Browser.close').catch(() => {});
} finally {
  await killChromeTree(chrome);
  server.close();
  await sleep(500);
  try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
}

writeFileSync(join(outDir, 'ts-staff-e2e.json'), JSON.stringify({ steps, errors }, null, 2) + '\n');
const ok = steps.find((x) => x.step === 'tap MARK AS READY')?.savedStatus === 'Ready' && steps.find((x) => x.step === 'wrong PIN')?.stillOnLogin && steps.find((x) => x.step === 'logout')?.staffRowsLeft === 0 && errors.length === 0;
if (!ok) { console.error('staff e2e failed', errors); process.exit(1); }
