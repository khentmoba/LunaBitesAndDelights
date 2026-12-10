import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('staff payments page builds cleanly without inline scripts or handlers', () => {
  const paymentsHtmlPath = join(root, 'build', 'app', 'staff', 'payments', 'index.html');
  assert.ok(existsSync(paymentsHtmlPath), 'build/app/staff/payments/index.html must exist');
  const html = readFileSync(paymentsHtmlPath, 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'staff payments must not have inline scripts');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'staff payments must not have inline event handlers');
});

test('formatExceptionTime renders in PHT regardless of device timezone', async () => {
  const { formatExceptionTime } = await import('../../app/src/staff/payments.ts');
  // 2026-12-03T04:05Z is 12:05 PM in Asia/Manila (UTC+8). In a UTC-default
  // test runtime the old device-timezone formatting rendered 4:05 AM.
  assert.equal(formatExceptionTime('2026-12-03T04:05:00.000Z'), 'Dec 3 · 12:05 PM');
  assert.equal(formatExceptionTime(''), '');
  assert.equal(formatExceptionTime('not-a-date'), '');
});

test('renderExceptionCard escapes untrusted HTML and renders open/resolved states', async () => {
  const { renderExceptionCard, formatPeso } = await import('../../app/src/staff/payments.ts');
  const openHtml = renderExceptionCard({
    id: 'ex1',
    sessionId: 'cs_<script>alert(1)</script>',
    paymentId: 'pay_123',
    orderDocId: 'doc-77',
    referenceNumber: 'REF-42',
    paidCentavos: 26300,
    expectedCentavos: 25000,
    reason: 'Amount mismatch <b>₱263.00</b> paid',
    source: 'paymongo',
    status: 'OPEN',
    lastSeenAt: '2026-12-03T04:00:00.000Z',
    expireAt: '2027-06-01T00:00:00.000Z',
  });
  assert.doesNotMatch(openHtml, /<script>/);
  assert.doesNotMatch(openHtml, /<b>₱263.00<\/b>/);
  assert.match(openHtml, /Needs review/);
  assert.match(openHtml, /REF-42/);
  assert.match(openHtml, /₱263\.00/);

  const resolvedHtml = renderExceptionCard({
    id: 'ex2',
    sessionId: '',
    paymentId: '',
    orderDocId: '',
    referenceNumber: '',
    paidCentavos: null,
    expectedCentavos: null,
    reason: '',
    source: '',
    status: 'RESOLVED',
    lastSeenAt: '',
    expireAt: '',
  });
  assert.match(resolvedHtml, /is-resolved/);
  assert.match(resolvedHtml, /Resolved/);
  assert.match(resolvedHtml, /Payment could not attach to an order\./);
  assert.doesNotMatch(resolvedHtml, /data-act="resolve"/, 'RESOLVED cards must not offer resolve');
  assert.match(openHtml, /data-act="resolve"/, 'OPEN cards must offer resolve (H1)');
  // While resolving, the button disables and labels the in-flight state.
  const resolvingHtml = renderExceptionCard(
    { id: 'ex1', sessionId: 'cs_1', paymentId: '', orderDocId: '', referenceNumber: '', paidCentavos: null, expectedCentavos: null, reason: 'x', source: '', status: 'OPEN', lastSeenAt: '', expireAt: '' },
    'ex1',
  );
  assert.match(resolvingHtml, /data-act="resolve"[^>]*disabled/);
  assert.match(resolvingHtml, /Resolving…/);

  assert.equal(formatPeso(null), '—');
  assert.equal(formatPeso(0), '₱0.00');
  assert.equal(formatPeso(1234567), '₱12,345.67');
});

test('mountPayments removes its click listener on cleanup and renders the exception list', async () => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://lunabitesanddelights.test/staff/payments/' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;

  const fnCalls = [];
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.includes('app/src/staff/payments.ts') && specifier === './call.ts') {
        const q = context.parentURL.includes('?') ? context.parentURL.slice(context.parentURL.indexOf('?')) : '';
        const r = next(specifier, context);
        return q && !r.url.includes('?') ? { ...r, url: r.url + q } : r;
      }
      if (context.parentURL?.includes('app/src/staff/payments.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://payments-firebase', shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url === 'stub://payments-firebase') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export async function callFn(name, params) {
            globalThis.__paymentsFnCalls.push({ name, params });
            if (name === 'getPaymentExceptions') {
              return {
                success: true,
                // Exactly-100 regression guard: banner is hasMore-driven,
                // never length-driven, so this short page carries no banner.
                hasMore: false,
                exceptions: [{
                  id: 'ex1', sessionId: 'cs_1', paymentId: 'pay_1', orderDocId: 'doc-1',
                  referenceNumber: 'REF-1', paidCentavos: 26300, expectedCentavos: 25000,
                  reason: 'Amount mismatch', source: 'paymongo', status: 'OPEN',
                  lastSeenAt: '2026-12-03T04:00:00.000Z', expireAt: '2027-06-01T00:00:00.000Z',
                }],
              };
            }
            return { success: true };
          }`,
        };
      }
      return next(url, context);
    },
  });

  globalThis.__paymentsFnCalls = fnCalls;
  try {
    const { mountPayments } = await import(`../../app/src/staff/payments.ts?cleanup=${Date.now()}`);
    const rootEl = dom.window.document.getElementById('app');
    const staff = { uid: 's1', name: 'Staff', role: 'staff' };
    const cleanup1 = mountPayments(rootEl, () => staff);
    await new Promise((r) => setTimeout(r, 20));

    assert.match(rootEl.textContent, /Amount mismatch/);
    assert.match(rootEl.textContent, /₱263\.00/);
    assert.equal(fnCalls[0].name, 'getPaymentExceptions');
    assert.deepEqual(fnCalls[0].params, { status: 'OPEN' });

    // H1: OPEN cards carry a resolve action that calls
    // resolvePaymentException with the session id and drops the tile.
    const resolveBtn = rootEl.querySelector('[data-act="resolve"]');
    assert.ok(resolveBtn, 'OPEN exception card must render a resolve button');
    assert.equal(resolveBtn.dataset.excSession, 'cs_1');
    resolveBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    const resolveCall = fnCalls.find((c) => c.name === 'resolvePaymentException');
    assert.ok(resolveCall, 'resolve click must call resolvePaymentException');
    assert.deepEqual(resolveCall.params, { sessionId: 'cs_1' });
    assert.doesNotMatch(rootEl.textContent, /Amount mismatch/, 'resolved tile leaves the OPEN list without a refetch');
    // RESOLVED cards render no resolve button.
    assert.equal(rootEl.querySelector('[data-act="resolve"]'), null);

    cleanup1();
    const cleanup2 = mountPayments(rootEl, () => staff);
    await new Promise((r) => setTimeout(r, 20));

    const callsBefore = fnCalls.length;
    rootEl.querySelector('[data-act="refresh"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fnCalls.length - callsBefore, 1, 'refresh click must fire once after remount');
    cleanup2();
  } finally {
    hooks.deregister();
    delete globalThis.__paymentsFnCalls;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
  }
});
