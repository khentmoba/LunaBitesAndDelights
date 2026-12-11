// End-to-end kiosk order: a shopper fills in checkout in headless muted
// Chrome, the TypeScript kiosk writes the order through firestore.rules on the
// emulator and calls sendOrderNotification, and the receipt shows it.
//
//   PUBLIC_FIREBASE_EMULATORS=1 npm run build --prefix app
//   cd functions && npx firebase-tools emulators:exec --project demo-lunaexpress \
//     --only auth,firestore,functions "node ../tool/parity/order_e2e.mjs --out=../docs/evidence"
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { connectCdp as cdp, killChromeTree, parseCliArgs, startEmulatorSiteServer, waitForChromeDebugPort } from './cdp.mjs';

export const ORDER_E2E_CART = [
  { id: 'sm3', name: 'S3 – Shawarma Rice', emoji: '', imageUrl: 'images/sulit_shawarma.webp', variant: '', price: 99, quantity: 2 },
  { id: 'mc1', name: 'Milo Dinosaur', emoji: '', imageUrl: 'images/milo_dinosaur.webp', variant: '', price: 65, quantity: 1 },
];

async function main() {
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(join(root, 'functions', 'package.json'));
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const args = parseCliArgs();
const siteDir = resolve(args.site ?? join(root, 'build', 'app'));
const outDir = resolve(args.out ?? join(root, 'docs', 'evidence'));
mkdirSync(outDir, { recursive: true });
const chromePath = args.chrome ?? process.env.CHROME_PATH ?? (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.GCLOUD_PROJECT?.startsWith('demo-')) throw new Error('Run inside emulators:exec with a demo- project');

const db = getFirestore(initializeApp({ projectId: process.env.GCLOUD_PROJECT }));

const { server, port } = await startEmulatorSiteServer(siteDir);

const CART = ORDER_E2E_CART;
const RUNS = [
  { name: 'pickup-cash', type: 'Pickup', draft: null },
  {
    name: 'delivery-cash', type: 'Delivery',
    // What the map page leaves behind after CONFIRM LOCATION.
    draft: { name: '', phone: '', address: 'Purok 5, Poblacion, Magallanes, Agusan del Norte', orderType: 'Delivery', paymentMethod: 'Cash', lat: 9.0212, lng: 125.5181, pinned: true, distance: 0.13, pendingDocId: null, pendingNumber: null },
  },
];

const profileDir = mkdtempSync(join(tmpdir(), 'luna-e2e-'));
const results = [];
const { chrome, browser, debugPort } = await waitForChromeDebugPort({ chromePath, profileDir });
try {

  for (const run of RUNS) {
    const { browserContextId } = await browser.send('Target.createBrowserContext');
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const s = await cdp(list.find((p) => p.id === targetId).webSocketDebuggerUrl);
    const errors = [];
    s.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
      if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) errors.push(`console.${m.params.type} ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    });
    await s.send('Page.enable'); await s.send('Runtime.enable');
    const evaluate = async (expression) => (await s.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
    // Seed once, as the menu and map pages would have left the session.
    const seed = [`sessionStorage.setItem('luna.cart', ${JSON.stringify(JSON.stringify(CART))});`];
    if (run.draft) seed.push(`sessionStorage.setItem('luna.checkout', ${JSON.stringify(JSON.stringify(run.draft))});`);
    await s.send('Page.addScriptToEvaluateOnNewDocument', { source: `if (!sessionStorage.getItem('e2e.seeded')) { ${seed.join('')} sessionStorage.setItem('e2e.seeded', '1'); }` });
    await s.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await s.send('Page.navigate', { url: `http://127.0.0.1:${port}/kiosk/checkout` });
    // Wait for the checkout form itself (same waitFor pattern as staff_e2e):
    // a readyState poll that proceeds regardless after 10s turns a slow load
    // into clicks on missing elements whose failures evaluate swallows.
    const waitFor = async (expression, ms = 30000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await evaluate(expression).catch(() => false)) return true; await sleep(150); } return false; };
    // Existence is not paint: [data-confirm]/inputs sit in hidden static
    // HTML at parse. Wait for [data-filled] to unhide (cart.subscribe runs
    // renderCart() immediately, and restore() runs on pageshow) — that is
    // the first post-restore paint, and typing before it gets clobbered by
    // restore() (the old fixed 500ms sleep masked this).
    const formReady = await waitFor(`!document.querySelector('[data-filled]')?.hidden`);
    if (!formReady) throw new Error(`checkout form never rendered (${run.name})`);
    if (run.draft) {
      const restored = await waitFor(`document.querySelector('textarea[name=address]').value === ${JSON.stringify(run.draft.address)}`);
      if (!restored) throw new Error(`checkout restore never painted (${run.name})`);
    }

    // restore() runs on pageshow AND again when the staff hint settles
    // non-staff (checkout.astro:771-777), and it overwrites the inputs from
    // the stored draft each time. [data-filled] unhides on the immediate
    // renderCart() subscribe, so typing can land before that second pass:
    // on slow runners the values get clobbered back to empty and never stick.
    // Re-type inside the wait loop so the values survive the late restore.
    const typeShopper = async () => evaluate(`(() => {
      document.querySelector('[data-group="type"][data-value="${run.type}"]')?.click();
      document.querySelector('[data-group="pay"][data-value="Cash"]')?.click();
      const set = (sel, v) => { const el = document.querySelector(sel); if (!el) return; el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
      set('input[name=name]', 'Ana Reyes');
      set('input[name=phone]', '0917 123 4567');
      return true;
    })()`).catch(() => false);
    await typeShopper();
    // The form's input handlers (name/phone validation, draft persistence)
    // run on the input events dispatched above; wait until the typed values
    // are reflected so the click below submits a valid order, instead of a
    // fixed 200ms sleep. (CONFIRM's disabled state only tracks the
    // delivery-block/loading flags in render(), so it is not a readiness
    // signal for pickup.)
    const typedOk = async () => evaluate(`document.querySelector('input[name=name]')?.value === 'Ana Reyes' && document.querySelector('input[name=phone]')?.value.includes('123')`).catch(() => false);
    let typed = false;
    const typedDeadline = Date.now() + 30000;
    while (Date.now() < typedDeadline) {
      if (await typedOk()) { typed = true; break; }
      await typeShopper();
      await sleep(150);
    }
    if (!typed) throw new Error(`checkout inputs never took the typed values (${run.name})`);
    const button = await evaluate(`document.querySelector('[data-confirm]').textContent.trim()`);
    const t0 = Date.now();
    await evaluate(`document.querySelector('[data-confirm]').click(), true`);
    let path = '';
    while (Date.now() - t0 < 30000 && path.replace(/\/$/, '') !== '/kiosk/receipt') { await sleep(200); path = await evaluate('location.pathname').catch(() => ''); }
    const elapsed = Date.now() - t0;
    // Receipt paint is async (session + callable round-trips); wait for the
    // receipt to unhide with a populated headline instead of a fixed 1.5s
    // settle before reading ([data-headline] exists empty in hidden static
    // HTML, so existence alone proves nothing).
    const painted = await waitFor(`!document.querySelector('[data-receipt]')?.hidden && !!document.querySelector('[data-headline]')?.textContent?.trim()`, 15000);
    if (!painted) throw new Error(`receipt never painted (${run.name})`);
    const receipt = await evaluate(`({
      headline: document.querySelector('[data-headline]')?.textContent,
      number: document.querySelector('[data-number]')?.textContent,
      rows: [...document.querySelectorAll('.rc-row')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim()),
      total: document.querySelector('[data-total]')?.textContent,
      snack: document.querySelector('.snack')?.textContent?.trim() ?? null,
      cartLeft: sessionStorage.getItem('luna.cart'),
      draftLeft: sessionStorage.getItem('luna.checkout'),
    })`);
    const { data } = await s.send('Page.captureScreenshot', { format: 'png' });
    const shot = `ts-kiosk-order-e2e-${run.name}-390.png`;
    writeFileSync(join(outDir, shot), Buffer.from(data, 'base64'));

    const orderId = receipt.number?.replace('ORDER # ', '');
    const snap = orderId ? await db.collection('orders').where('orderId', '==', orderId).get() : null;
    const doc = snap?.docs[0];
    const saved = doc ? { id: doc.id, ...doc.data(), timestamp: doc.data().timestamp?.toDate().toISOString() } : null;
    results.push({ run: run.name, button, reachedReceipt: path.replace(/\/$/, '') === '/kiosk/receipt', elapsedMs: elapsed, receipt, saved, screenshot: shot, errors });
    s.ws.close();
    await browser.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
  }
  await browser.send('Browser.close').catch(() => {});
} finally {
  await killChromeTree(chrome);
  server.close();
  await sleep(500);
  try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
}

const out = join(outDir, 'ts-kiosk-order-e2e.json');
writeFileSync(out, JSON.stringify(results, null, 2) + '\n');
console.log(JSON.stringify(results, null, 2));
// Fail on page exceptions and console.error (the fees suite gates the same
// way); console.warning stays recorded in the JSON but must not fail the
// suite, so filter it out of the gate rather than dropping it from evidence.
const pageErrors = (r) => r.errors.filter((e) => !e.startsWith('console.warning '));
if (results.some((r) => !r.reachedReceipt || !r.saved || pageErrors(r).length)) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
