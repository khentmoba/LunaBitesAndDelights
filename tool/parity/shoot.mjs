// Screen-parity capture: screenshots every storefront, kiosk, and staff screen
// at the supported viewports against the Firebase emulators (demo project) in
// headless muted Chrome.
//
//   PUBLIC_FIREBASE_EMULATORS=1 npm --prefix app run build
//   cd functions && npx firebase-tools emulators:exec --project demo-lunaexpress \
//     --only auth,firestore,functions "node ../tool/parity/shoot.mjs"
//
// Screens poll their own readiness selector/expression and captures run in
// parallel (--concurrency=N, default min(8, max(2, CPU count))) instead of
// fixed settle sleeps.
// Output: docs/evidence/parity/<target>/<screen>-<width>.png
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { availableParallelism, tmpdir } from 'node:os';
import { connectCdp as cdp, killChromeTree, parseCliArgs, startEmulatorSiteServer, waitForChromeDebugPort } from './cdp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(join(root, 'functions', 'package.json'));
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');

const args = parseCliArgs();
const target = args.target ?? 'ts';
const siteDir = resolve(args.site ?? join(root, 'build', 'app'));
const outDir = resolve(args.out ?? join(root, 'docs', 'evidence', 'parity', target));
const only = args.only ? new Set(String(args.only).split(',')) : null;
const chromePath = args.chrome ?? process.env.CHROME_PATH ?? (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) throw new Error('Run inside emulators:exec with a demo- project');

const VIEWPORTS = [[320, 640, 2], [390, 844, 2], [768, 1024, 2], [1440, 900, 1]];

const SCREENS = [
  { name: 'storefront-home', path: '/', full: true, ready: '#hero-title' },
  { name: 'storefront-menu', path: '/menu/', full: true, ready: '#menu-title' },
  { name: 'storefront-404', path: '/404.html', full: true, ready: 'main.card h1' },
  { name: 'kiosk-splash', path: '/kiosk/', ready: '.splash__start' },
  { name: 'kiosk-menu', path: '/kiosk/menu', ready: '.menu .tile' },
  { name: 'kiosk-cart-empty', path: '/kiosk/cart', ready: '[data-empty]:not([hidden])' },
  { name: 'kiosk-cart', path: '/kiosk/cart?cart=1', ready: '[data-filled]:not([hidden]) [data-rows] .row' },
  { name: 'kiosk-checkout', path: '/kiosk/checkout?cart=1', ready: '[data-filled]:not([hidden]) [data-confirm]' },
  // `ready` selectors prove the fixture painted (not the redirect target):
  // the receipt headline and the GCash summary/ready button only exist once
  // the seeded handoff was accepted.
  { name: 'kiosk-receipt', path: '/kiosk/receipt', session: () => ({ 'luna.receipt': TS_RECEIPT }), ready: '[data-headline]:not(:empty)' },
  { name: 'kiosk-gcash', path: '/kiosk/gcash', session: () => ({ 'luna.pending': TS_PENDING }), script: 'window.open = () => null;', callables: () => ({ createCheckoutSession: { checkoutUrl: 'https://checkout.paymongo.com/cs_parity', checkoutSessionId: 'cs_parity' } }), ready: '[data-summary]:not(:empty)' },
  { name: 'kiosk-checkout-delivery', path: '/kiosk/checkout?cart=1', session: () => ({ 'luna.checkout': TS_DELIVERY_DRAFT }), ready: '[data-filled]:not([hidden]) [data-confirm]', readyExpr: "document.querySelector('textarea[name=address]')?.value?.length > 0" },
  { name: 'staff-console', path: '/kiosk/menu?staff=1', session: () => ({}), script: "(() => { const t = setInterval(() => { const b = document.querySelector('[data-console]'); if (b && !b.hidden) { clearInterval(t); b.click(); } }, 50); setTimeout(() => clearInterval(t), 15000); })();", readyExpr: "!!document.querySelector('.scon__panel')" },
  { name: 'kiosk-map', path: '/kiosk/map', session: () => ({ 'luna.checkout': TS_DELIVERY_DRAFT }), script: () => MAP_STUBS, ready: '[data-map]', readyExpr: "document.querySelector('[data-address]')?.classList.contains('has-address')" },
  { name: 'staff-login', path: '/staff/', ready: '[data-digit="1"]' },
  { name: 'staff-payments', path: '/staff/payments?staff=1', readyExpr: "[...document.querySelectorAll('.spay-card')].some((c) => c.textContent.trim().length > 0)" },
  { name: 'kiosk-gcash-review', path: '/kiosk/gcash', session: () => ({ 'luna.pending': TS_PENDING }), callables: () => ({ createCheckoutSession: { success: true, paidAmountMismatch: true, checkoutSessionId: 'cs_review' } }), ready: '[data-summary]:not(:empty)' },
  { name: 'staff-kds', path: '/staff/kds?staff=1', ready: '.kds [data-board] [data-list]' },
  { name: 'staff-dashboard', path: '/staff/dashboard?staff=1', ready: '.dash .stat', readyExpr: "!!document.querySelector('.dhead__hi') && !!document.querySelector('.otile__num')" },
  { name: 'staff-analytics', path: '/staff/analytics?staff=1', ready: '.rep .rep__main', readyExpr: "!!document.querySelector('.rep__main .rcard') || !!document.querySelector('.rep__main .rnone')" },
  { name: 'staff-lifetime', path: '/staff/lifetime?staff=1', ready: '.rep .rep__main', readyExpr: "!!document.querySelector('.rep__main .rcard') || !!document.querySelector('.rep__main .rnone')" },
  { name: 'staff-menu', path: '/kiosk/menu?staff=1', ready: '.menu .tile', readyExpr: "!!document.querySelector('[data-staff]:not([hidden])')" },
  { name: 'staff-checkout', path: '/kiosk/checkout?cart=1&staff=1', ready: '[data-filled]:not([hidden]) [data-confirm]', readyExpr: "!!document.querySelector('[data-add-fee]:not([hidden])')" },
];

const TS_CART = [
  { id: 'sm3', name: 'S3 – Shawarma Rice', emoji: '🌯🍚', imageUrl: 'images/sulit_shawarma.webp', variant: '', price: 99, quantity: 2 },
  { id: 'mc1', name: 'Milo Craze', emoji: '🥤', imageUrl: '', variant: 'Oreo', price: 65, quantity: 1 },
];

// What flutter_preview.dart passes ReceiptPage and GCashCheckoutPage for
// ?push=receipt and ?push=gcash. Receipt/pending hand-offs are durable
// (localStorage, {at, value} envelope, 2h TTL): seeding the legacy
// sessionStorage form made the pages drop the fixture and redirect, so the
// capture silently painted the menu/checkout screen instead.
const TS_ITEMS = TS_CART.map(({ name, variant, price, quantity }) => ({ name, variant, price, quantity }));
const TS_RECEIPT = {
  orderNumber: 'LU-261115-001', customerName: 'Ana Reyes', customerAddress: 'Purok 5, Poblacion Magallanes',
  customerPhone: '09171234567', items: TS_ITEMS, total: 263, timeStr: 'Nov 15, 2026 · 12:30 PM',
  isWalkIn: false, orderType: 'Delivery', telegramSent: true,
};
const TS_PENDING = {
  orderDocId: 'parityorder', orderId: 'LU-261115-001', amount: 263, items: TS_ITEMS,
  customerName: 'Ana Reyes', customerPhone: '09171234567', receipt: TS_RECEIPT,
};

// A pinned delivery draft, and the map page's browser services answered
// in-page: no position, and a fixed Nominatim reply.
const TS_DELIVERY_DRAFT = {
  name: 'Ana Reyes', phone: '09171234567', address: 'Purok 5, Poblacion, Magallanes, Agusan del Norte, Caraga, 8604, Philippines',
  orderType: 'Delivery', paymentMethod: 'Cash', lat: 9.020509, lng: 125.517591, pinned: true, distance: 0.4, pendingDocId: null, pendingNumber: null,
};
const MAP_STUBS = `
  Object.defineProperty(navigator, 'geolocation', { value: { getCurrentPosition: (ok, fail) => fail({ code: 1 }) } });
  const realFetch = window.fetch.bind(window);
  window.fetch = (url, init) => String(url).startsWith('https://nominatim.openstreetmap.org/')
    ? Promise.resolve(new Response(JSON.stringify({ display_name: ${JSON.stringify(TS_DELIVERY_DRAFT.address)}, address: { road: 'Purok 5', suburb: 'Poblacion', town: 'Magallanes' } }), { headers: { 'Content-Type': 'application/json' } }))
    : realFetch(url, init);
`;

// Fixed seed so both targets render identical data.
const today = new Date();
// Same PHT (UTC+8) day as phtDateLabel in functions/src/util.ts, or analytics finds no orders before 08:00 PHT.
const dateLabel = new Date(today.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
const order = (n, name, over = {}) => ({
  orderId: `LU-261115-00${n}`, customerName: name, customerPhone: '09171234567', customerAddress: 'Purok 5, Poblacion Magallanes',
  items: [{ name: 'S3 – Shawarma Rice', variant: '', price: 99, quantity: 2 }, { name: 'Milo Craze', variant: 'Oreo', price: 65, quantity: 1 }],
  totalAmount: 263, type: 'Delivery', entryType: 'Kiosk', paymentMethod: 'Cash', paymentStatus: 'NOT PAID',
  status: 'Pending', dateLabel, timestamp: Timestamp.fromMillis(today.getTime() - n * 60000), ...over,
});
const SEED = [
  order(1, 'Ana Reyes'),
  order(2, 'Ben Cruz', { status: 'Preparing', type: 'Pickup' }),
  order(3, 'Carla Lim', { status: 'Ready', type: 'Walk-In', entryType: 'Staff', paymentStatus: 'PAID' }),
  order(4, 'Dan Santos', { status: 'Completed', paymentMethod: 'GCash', paymentStatus: 'PAID' }),
  order(5, 'Eva Ramos', { status: 'Completed', type: 'Pickup', paymentStatus: 'PAID', items: [{ name: 'Fries & Nachos Overload', variant: 'Barkada', price: 150, quantity: 1 }], totalAmount: 150 }),
];

// The harness staff user's Firebase Auth session, from the auth emulator.
const API_KEY = 'AIzaSyBAtF167ua5zEH-xhP2U9dObFWlQz3lF-Y';
async function staffSession() {
  const res = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'staff@parity.test', password: 'parity-only', returnSecureToken: true }),
  });
  const r = await res.json();
  if (!r.idToken) throw new Error(`staff sign-in failed: ${JSON.stringify(r)}`);
  return {
    key: `firebase:authUser:${API_KEY}:[DEFAULT]`,
    value: {
      uid: r.localId, email: r.email, emailVerified: false, isAnonymous: false, providerData: [],
      stsTokenManager: { refreshToken: r.refreshToken, accessToken: r.idToken, expirationTime: Date.now() + Number(r.expiresIn) * 1000 },
      createdAt: String(Date.now()), lastLoginAt: String(Date.now()), apiKey: API_KEY, appName: '[DEFAULT]',
    },
  };
}
let staffSessionPromise = null;
function cachedStaffSession() {
  if (!staffSessionPromise) {
    staffSessionPromise = staffSession().catch((err) => {
      staffSessionPromise = null;
      throw err;
    });
  }
  return staffSessionPromise;
}
// Runs in the page: the row firebase/auth's IndexedDB persistence reads on start.
const persistStaffUser = ({ key, value }) => new Promise((resolve, reject) => {
  const open = indexedDB.open('firebaseLocalStorageDb', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('firebaseLocalStorage', { keyPath: 'fbase_key' });
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const tx = open.result.transaction('firebaseLocalStorage', 'readwrite');
    tx.objectStore('firebaseLocalStorage').put({ fbase_key: key, value });
    tx.oncomplete = () => { open.result.close(); resolve(true); };
    tx.onerror = () => reject(tx.error);
  };
});

let chrome, serverToClose, browser; const profileDir = join(tmpdir(), `luna-parity-${process.pid}`);
try {
  mkdirSync(outDir, { recursive: true });
  initializeApp({ projectId: process.env.GCLOUD_PROJECT });
  const db = getFirestore();
  const staff = await getAuth().createUser({ uid: 'staff_tester', email: 'staff@parity.test', password: 'parity-only' });
  await getAuth().setCustomUserClaims(staff.uid, { role: 'staff' });
  for (const [i, o] of SEED.entries()) await db.doc(`orders/seed${i + 1}`).set(o);
  // Payment-exception fixtures for the staff Payments screen (audit P2-1:
  // a dashboard-resolved exception must paint RESOLVED with no resolve button).
  const exceptionSeed = [
    { sessionId: 'cs_open_1', paymentId: 'pay_1', orderDocId: 'seed1', referenceNumber: 'LU-261115-001', paidCentavos: 9900, expectedCentavos: 12000, reason: 'checkout_reuse_amount_mismatch (paid=9900, expected=12000)', source: 'checkout_reuse', status: 'OPEN', lastSeenAt: new Date(today.getTime() - 30 * 60000).toISOString(), expireAt: new Date(today.getTime() + 180 * 24 * 3600000).toISOString() },
    { sessionId: 'cs_done_1', paymentId: 'pay_2', orderDocId: 'seed2', referenceNumber: 'LU-261115-002', paidCentavos: 26300, expectedCentavos: 26300, reason: 'webhook_amount_mismatch (paid=26300, expected=26300)', source: 'webhook', status: 'RESOLVED', lastSeenAt: new Date(today.getTime() - 90 * 60000).toISOString(), expireAt: new Date(today.getTime() + 180 * 24 * 3600000).toISOString() },
  ];
  for (const [i, e] of exceptionSeed.entries()) await db.doc(`paymentExceptions/exc${i + 1}`).set(e);
  for (let i = 0; i < 100 && (await db.collection('kds_orders').count().get()).data().count < SEED.length; i++) await sleep(100);

  const { server, port } = await startEmulatorSiteServer(siteDir, { fallback404: true });
  serverToClose = server;
  const launched = await waitForChromeDebugPort({ chromePath, profileDir, extraFlags: ['--enable-unsafe-swiftshader'] });
  chrome = launched.chrome;
  const debugPort = launched.debugPort;
  browser = launched.browser;
  const errors = [];
  const timedOut = [];
  const manifest = { target, capturedAt: new Date().toISOString(), viewports: VIEWPORTS, screens: [] };

  // Each capture gets a fresh browser context, so no auth state or IndexedDB
  // lock carries over from the previous page.
  async function capture(screen, path, [w, h, dpr]) {
    const { browserContextId } = await browser.send('Target.createBrowserContext');
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const s = await cdp(list.find((p) => p.id === targetId).webSocketDebuggerUrl);
    try {
      await s.send('Page.enable'); await s.send('Runtime.enable');
      s.ws.addEventListener('message', (e) => {
        const m = JSON.parse(e.data);
        if (m.method === 'Runtime.exceptionThrown') errors.push(`${screen.name}-${w}: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
        if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(`${screen.name}-${w}: console.error ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
      });
      const evaluate = async (expression) => (await s.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
      if (/[?&]cart=1/.test(path)) {
        await s.send('Page.addScriptToEvaluateOnNewDocument', { source: `sessionStorage.setItem('luna.cart', ${JSON.stringify(JSON.stringify(TS_CART))})` });
      }
      if (screen.session) {
        // luna.receipt / luna.pending are durable hand-offs (see handoff.ts):
        // seed them in localStorage with the {at, value} envelope; every
        // other key is a plain sessionStorage draft/cart string.
        const DURABLE = new Set(['luna.receipt', 'luna.pending']);
        const writes = Object.entries(screen.session()).map(([k, v]) => DURABLE.has(k)
          ? `localStorage.setItem(${JSON.stringify(k)}, JSON.stringify({ at: Date.now(), value: ${JSON.stringify(v)} }));`
          : `sessionStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(JSON.stringify(v))});`);
        await s.send('Page.addScriptToEvaluateOnNewDocument', { source: writes.join('') + (typeof screen.script === 'function' ? screen.script() : screen.script ?? '') });
      }
      if (screen.callables) {
        const table = screen.callables();
        const cors = [{ name: 'Access-Control-Allow-Origin', value: '*' }, { name: 'Access-Control-Allow-Headers', value: '*' }, { name: 'Access-Control-Allow-Methods', value: 'POST, OPTIONS' }];
        s.ws.addEventListener('message', (e) => {
          const m = JSON.parse(e.data);
          if (m.method !== 'Fetch.requestPaused') return;
          const name = Object.keys(table).find((n) => m.params.request.url.endsWith(`/${n}`));
          if (!name) { s.send('Fetch.continueRequest', { requestId: m.params.requestId }).catch(() => {}); return; }
          const preflight = m.params.request.method === 'OPTIONS';
          s.send('Fetch.fulfillRequest', {
            requestId: m.params.requestId, responseCode: preflight ? 204 : 200,
            responseHeaders: [...cors, { name: 'Content-Type', value: 'application/json' }],
            body: preflight ? '' : Buffer.from(JSON.stringify({ result: table[name] })).toString('base64'),
          }).catch(() => {});
        });
        await s.send('Fetch.enable', { patterns: Object.keys(table).map((n) => ({ urlPattern: `*/${n}` })) });
      }
      await s.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dpr, mobile: w < 700 });
      let referrer;
      if (/[?&]staff=1/.test(path)) {
        await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/404.html` });
        for (let i = 0; i < 100 && (await evaluate('document.readyState').catch(() => '')) !== 'complete'; i++) await sleep(50);
        await evaluate(`(${persistStaffUser})(${JSON.stringify(await cachedStaffSession())})`);
        referrer = `http://127.0.0.1:${port}/kiosk/`;
      }
      await s.send('Page.navigate', { url: `http://127.0.0.1:${port}${path}`, ...(referrer ? { referrer } : {}) });
      // Flutter: wait for the first frame (the HTML splash fades out); plain pages: load + fonts.
      const t0 = Date.now();
      let ready = false;
      while (!ready && Date.now() - t0 < 45000) {
        ready = await evaluate(`document.readyState === 'complete' && (() => { const l = document.getElementById('loading-screen'); return !l || l.classList.contains('fade-out'); })()`).catch(() => false);
        if (!ready) await sleep(100);
      }
      if (!ready) timedOut.push(`${screen.name}-${w}`);
      await evaluate(`document.fonts ? document.fonts.ready.then(() => true) : true`).catch(() => {});
      // Poll the screen's own readiness selector/expression instead of a
      // fixed settle sleep; only screens without one fall back to a short drain.
      if (screen.ready || screen.readyExpr) {
        const readyT0 = Date.now();
        let painted = false;
        while (!painted && Date.now() - readyT0 < 45000) {
          painted = await evaluate(`(() => {
            const sels = ${JSON.stringify(Array.isArray(screen.ready) ? screen.ready : screen.ready ? [screen.ready] : [])};
            if (!sels.every((sel) => !!document.querySelector(sel))) return false;
            ${screen.readyExpr ? `if (!(${screen.readyExpr})) return false;` : ''}
            return true;
          })()`).catch(() => false);
          if (!painted) await sleep(100);
        }
        if (!painted) timedOut.push(`${screen.name}-${w}`);
      } else {
        await sleep(screen.settle ?? 250);
      }
      // Wait for fonts, animations, images and two frames so the capture has
      // the same settled paint the old fixed sleeps were approximating.
      await evaluate(`(async () => {
        if (document.fonts?.ready) await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2000))]);
        const anims = (document.getAnimations ? document.getAnimations() : []).filter((a) => {
          try {
            const timing = a.effect?.getTiming?.();
            return !timing || (timing.iterations !== Infinity && timing.iterations !== 'Infinity');
          } catch { return false; }
        });
        if (anims.length) await Promise.race([Promise.all(anims.map((a) => a.finished.catch(() => {}))), new Promise((r) => setTimeout(r, 2000))]);
        const imgs = [...document.images].filter((i) => !i.complete);
        if (imgs.length) await Promise.race([Promise.all(imgs.map((i) => new Promise((r) => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))), new Promise((r) => setTimeout(r, 2000))]);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return true;
      })()`).catch(() => {});
      await sleep(100);
      await evaluate(`document.querySelectorAll('.firebase-emulator-warning').forEach((e) => e.remove()); true`).catch(() => {});
      const shot = { format: 'png' };
      if (screen.full) {
        const { contentSize } = await s.send('Page.getLayoutMetrics');
        shot.captureBeyondViewport = true;
        shot.clip = { x: 0, y: 0, width: w, height: Math.min(Math.ceil(contentSize.height), 16000), scale: 1 };
      }
      const { data } = await s.send('Page.captureScreenshot', shot);
      const file = `${screen.name}-${w}.png`;
      writeFileSync(join(outDir, file), Buffer.from(data, 'base64'));
      console.log(`captured ${file}${ready ? '' : ' (TIMED OUT waiting for first frame)'}`);
      return { name: screen.name, width: w, file, path, ready };
    } finally {
      s.ws.close();
      await browser.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    }
  }

  async function captureWithRetry(screen, path, vp) {
    try {
      return await capture(screen, path, vp);
    } catch (err) {
      const msg = String(err?.message || err);
      if (!/CDP .* timed out|WebSocket|socket|Target\.|Inspected target navigated|chrome/i.test(msg)) throw err;
      await sleep(250);
      return capture(screen, path, vp);
    }
  }

  const tasks = [];
  for (const screen of SCREENS) {
    if (only && !only.has(screen.name)) continue;
    for (const vp of VIEWPORTS) tasks.push({ screen, vp });
  }
  const defaultConcurrency = Math.min(8, Math.max(2, availableParallelism()));
  const requested = args.concurrency === undefined ? defaultConcurrency : Number(args.concurrency);
  const concurrency = Number.isFinite(requested) && requested > 0
    ? Math.max(1, Math.min(8, Math.floor(requested)))
    : defaultConcurrency;
  const results = new Array(tasks.length);
  const failures = [];
  let nextTask = 0;
  let aborted = false;
  const worker = async () => {
    for (;;) {
      if (aborted) return;
      const i = nextTask++;
      if (i >= tasks.length) return;
      const { screen, vp } = tasks[i];
      try {
        results[i] = await captureWithRetry(screen, screen.path, vp);
      } catch (err) {
        aborted = true;
        failures.push({ task: `${screen.name}-${vp[0]}`, error: err });
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));
  if (failures.length) {
    const detail = failures.map((f) => `${f.task}: ${f.error?.stack || f.error}`).join('\n');
    throw new Error(`shoot capture failed:\n${detail}`);
  }
  manifest.screens = results.filter(Boolean);
  manifest.timedOut = [...timedOut].sort();
  manifest.errors = [...errors].sort();
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  if (errors.length) console.log(`page errors:\n${errors.join('\n')}`);
  if (timedOut.length) { console.log(`timed out: ${timedOut.join(', ')}`); process.exitCode = 1; }
  browser.ws.close();
} finally {
  try { browser?.ws?.close(); } catch {}
  if (chrome) await killChromeTree(chrome);
  serverToClose?.close();
  for (let i = 0; i < 5; i++) { try { rmSync(profileDir, { recursive: true, force: true }); break; } catch { await sleep(400); } }
}
