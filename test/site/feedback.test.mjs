import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function inlineScriptOf(html) {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  return matches.length ? matches[matches.length - 1][1] : '';
}

/// Reads the built storefront JS bundle referenced by <script type="module">
/// (Astro emits /_astro/<page>.<hash>.js, ESM with side-effect imports of
/// shared chunks). jsdom cannot load module scripts, so this inlines the
/// bundle graph (relative imports only) into one classic script that tests
/// eval — the exact code production serves under the strict CSP.
function bundleScriptOf(html, rel) {
  const m = html.match(/<script[^>]*type="module"[^>]*src="([^"]+)"/i)
    || html.match(/<script[^>]*src="([^"]+)"[^>]*type="module"/i);
  assert.ok(m, rel + ' must reference a built JS bundle (script type="module")');
  const seen = new Set();
  const read = (spec) => {
    const file = join(root, 'build', 'app', spec.replace(/^\//, ''));
    assert.ok(existsSync(file), rel + ': bundle ' + spec + ' missing from build/app');
    if (seen.has(file)) return '';
    seen.add(file);
    let code = readFileSync(file, 'utf8');
    const dir = dirname(file);
    code = code.replace(/import\s*(?:[^'";]+?\s*from\s*)?["']([^"']+)["'];?/g, (_m, dep) => {
      if (!dep.startsWith('.')) return '';
      const depFile = join(dir, dep);
      return readFile(depFile);
    });
    code = code.replace(/^\s*export\s+/gm, '');
    return code;
  };
  const readFile = (file) => {
    if (seen.has(file)) return '';
    seen.add(file);
    assert.ok(existsSync(file), rel + ': chunk ' + file + ' missing from build/app');
    let code = readFileSync(file, 'utf8');
    const dir = dirname(file);
    code = code.replace(/import\s*(?:[^'";]+?\s*from\s*)?["']([^"']+)["'];?/g, (_m, dep) => {
      if (!dep.startsWith('.')) return '';
      return readFile(join(dir, dep));
    });
    code = code.replace(/^\s*export\s+/gm, '');
    return code;
  };
  return read(m[1]);
}

test('storefront and menu footer note dialog opens, switches chips, validates, and submits', async () => {
  for (const [rel, expectedPage] of [
    ['build/app/index.html', '/'],
    ['build/app/menu/index.html', '/menu/'],
  ]) {
    const file = join(root, rel);
    assert.ok(existsSync(file), `${rel} must exist after build`);
    const html = readFileSync(file, 'utf8');
    const dom = new JSDOM(html, {
      runScripts: 'outside-only',
      url: `https://lunabitesanddelights.test${expectedPage}`,
    });
    const { window } = dom;
    window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });

    const calls = [];
    window.fetch = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ result: { success: true, id: 'n1' } }) };
    };

    window.eval(bundleScriptOf(html, rel));

    const doc = window.document;
    const openBtn = doc.querySelector('[data-open-note]');
    const dlg = doc.querySelector('[data-note-dialog]');
    assert.ok(openBtn, `${rel} must include footer Leave a note button`);
    assert.ok(dlg, `${rel} must include note dialog`);

    openBtn.click();
    assert.ok(dlg.hasAttribute('open'), `${rel} dialog opens on footer click`);

    const bugChip = dlg.querySelector('[data-note-chip="bug"]');
    bugChip.click();
    assert.equal(bugChip.getAttribute('aria-checked'), 'true');

    const msg = dlg.querySelector('[data-note-message]');
    const form = dlg.querySelector('[data-note-form]');
    const err = dlg.querySelector('[data-note-err]');
    msg.value = 'hi';
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(err.hidden, false, 'short message shows validation error');
    assert.equal(calls.length, 0);

    msg.value = 'Button overlapped on my phone';
    msg.dispatchEvent(new window.Event('input'));
    dlg.querySelector('[data-note-contact]').value = 'Ana';
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.data.category, 'bug');
    assert.equal(calls[0].body.data.message, 'Button overlapped on my phone');
    assert.equal(calls[0].body.data.contact, 'Ana');
    assert.equal(calls[0].body.data.page, expectedPage);
    assert.equal(dlg.querySelector('[data-note-done]').hidden, false);
  }
});

test('staff notes page builds cleanly without inline scripts or handlers', () => {
  const notesHtmlPath = join(root, 'build', 'app', 'staff', 'notes', 'index.html');
  assert.ok(existsSync(notesHtmlPath), 'build/app/staff/notes/index.html must exist');
  const html = readFileSync(notesHtmlPath, 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'staff notes must not have inline scripts');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'staff notes must not have inline event handlers');
});

test('renderNoteCard escapes untrusted HTML and renders open/done states', async () => {
  const { renderNoteCard } = await import('../../app/src/staff/notes.ts');
  const openHtml = renderNoteCard(
    {
      id: 'note1',
      category: 'menu',
      message: 'Add <script>alert(1)</script> shake',
      contact: '<b>Ana</b>',
      page: '/kiosk/receipt',
      orderNumber: 'ORD-77',
      viewport: '390x844',
      status: 'open',
      telegramSent: true,
      createdAt: '2026-12-03T04:00:00.000Z',
      resolvedAt: null,
      resolvedBy: null,
    },
    false,
  );
  assert.doesNotMatch(openHtml, /<script>/);
  assert.doesNotMatch(openHtml, /<b>Ana<\/b>/);
  assert.match(openHtml, /Menu wish/);
  assert.match(openHtml, /ORD-77/);
  assert.match(openHtml, /Mark Done/);
  assert.doesNotMatch(openHtml, /Not delivered to Telegram/);

  const doneHtml = renderNoteCard(
    {
      id: 'note2',
      category: 'bug',
      message: 'Fixed issue',
      contact: '',
      page: '/',
      orderNumber: '',
      viewport: '',
      status: 'done',
      telegramSent: false,
      createdAt: '',
      resolvedAt: '2026-12-03T05:00:00.000Z',
      resolvedBy: 'staff1',
    },
    false,
  );
  assert.match(doneHtml, /is-done/);
  assert.match(doneHtml, /Reopen/);
  assert.match(doneHtml, /Not delivered to Telegram/, 'undelivered notes are visibly flagged for staff');
});

test('formatNoteTime renders month/day and time without duplicating the ISO date', async () => {
  const { formatNoteTime } = await import('../../app/src/staff/notes.ts');
  const formatted = formatNoteTime('2026-12-03T04:18:00.000Z');
  assert.ok(formatted.includes('·'), `expected separator in ${formatted}`);
  assert.doesNotMatch(formatted, /\d{4}-\d{2}-\d{2}/, 'must not repeat YYYY-MM-DD');
  assert.equal(formatNoteTime(''), '');
  assert.equal(formatNoteTime('not-a-date'), '');
});

test('mountNotes removes its click listener on cleanup and renders server counts', async () => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://lunabitesanddelights.test/staff/notes/' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;

  const fnCalls = [];
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.includes('app/src/staff/notes.ts') && specifier === './call.ts') {
        const q = context.parentURL.includes('?') ? context.parentURL.slice(context.parentURL.indexOf('?')) : '';
        const r = next(specifier, context);
        return q && !r.url.includes('?') ? { ...r, url: r.url + q } : r;
      }
      if (context.parentURL?.includes('app/src/staff/notes.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://notes-firebase', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://notes-snackbar', shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url === 'stub://notes-firebase') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export async function callFn(name, params) {
            globalThis.__notesFnCalls.push({ name, params });
            if (name === 'getCustomerFeedback') {
              return {
                success: true,
                notes: [{
                  id: 'n1', category: 'bug', message: 'Test note', contact: '', page: '/',
                  orderNumber: '', viewport: '390x844', status: 'open', telegramSent: true,
                  createdAt: '2026-12-03T04:18:00.000Z', resolvedAt: null, resolvedBy: null,
                }],
                counts: { open: 250, done: 40, total: 290 },
              };
            }
            return { success: true };
          }`,
        };
      }
      if (url === 'stub://notes-snackbar') {
        return { format: 'module', shortCircuit: true, source: 'export function snack() {}' };
      }
      return next(url, context);
    },
  });

  globalThis.__notesFnCalls = fnCalls;
  try {
    const { mountNotes } = await import(`../../app/src/staff/notes.ts?cleanup=${Date.now()}`);
    const root = dom.window.document.getElementById('app');
    const staff = { uid: 's1', name: 'Staff', role: 'staff' };
    const cleanup1 = mountNotes(root, () => staff);
    await new Promise((r) => setTimeout(r, 20));

    assert.match(root.textContent, /Open 250/);
    assert.match(root.textContent, /Done 40/);
    assert.match(root.textContent, /All 290/);
    // The server returns one note against a count of 250 open: the screen must
    // say it is truncated instead of presenting the page as complete.
    assert.match(root.textContent, /Showing the latest 1 of 250 notes/);

    cleanup1();
    const cleanup2 = mountNotes(root, () => staff);
    await new Promise((r) => setTimeout(r, 20));

    const callsBefore = fnCalls.length;
    root.querySelector('[data-act="refresh"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fnCalls.length - callsBefore, 1, 'refresh click must fire once after remount');
    cleanup2();
  } finally {
    hooks.deregister();
    delete globalThis.__notesFnCalls;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
  }
});

test('mountNotes surfaces success:false errors and preserves cross-tab counts when counts are omitted', async () => {
  const dom = new JSDOM('<div id="app"></div>', { url: 'https://lunabitesanddelights.test/staff/notes/' });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;

  const responses = [
    { success: false, error: 'Notes service unavailable' },
    {
      success: true,
      notes: [
        {
          id: 'n1', category: 'bug', message: 'Open note', contact: '', page: '/',
          orderNumber: '', viewport: '390x844', status: 'open', telegramSent: true,
          createdAt: '2026-12-03T04:18:00.000Z', resolvedAt: null, resolvedBy: null,
        },
      ],
      counts: { open: 1, done: 5, total: 6 },
    },
    {
      success: true,
      notes: [
        {
          id: 'n1', category: 'bug', message: 'Open note', contact: '', page: '/',
          orderNumber: '', viewport: '390x844', status: 'open', telegramSent: true,
          createdAt: '2026-12-03T04:18:00.000Z', resolvedAt: null, resolvedBy: null,
        },
      ],
    },
  ];
  globalThis.__notesEdgeResponses = responses;

  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.includes('app/src/staff/notes.ts') && specifier === './call.ts') {
        const q = context.parentURL.includes('?') ? context.parentURL.slice(context.parentURL.indexOf('?')) : '';
        const r = next(specifier, context);
        return q && !r.url.includes('?') ? { ...r, url: r.url + q } : r;
      }
      if (context.parentURL?.includes('app/src/staff/notes.ts') || context.parentURL?.includes('app/src/staff/call.ts')) {
        if (specifier === '../kiosk/firebase.ts') return { url: 'stub://notes-edge-firebase', shortCircuit: true };
        if (specifier === '../kiosk/snackbar.ts') return { url: 'stub://notes-edge-snackbar', shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url === 'stub://notes-edge-firebase') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export async function callFn() {
            return globalThis.__notesEdgeResponses.shift() ?? { success: true, notes: [] };
          }`,
        };
      }
      if (url === 'stub://notes-edge-snackbar') {
        return { format: 'module', shortCircuit: true, source: 'export function snack() {}' };
      }
      return next(url, context);
    },
  });

  try {
    const { mountNotes } = await import(`../../app/src/staff/notes.ts?edge=${Date.now()}`);
    const root = dom.window.document.getElementById('app');
    const cleanup = mountNotes(root, () => ({ uid: 's1', name: 'Staff', role: 'staff' }));
    await new Promise((r) => setTimeout(r, 20));

    assert.match(root.textContent, /Notes service unavailable/, 'success:false must render error state');
    assert.doesNotMatch(root.textContent, /All caught up!/, 'success:false must not show empty caught-up state');

    // Refresh loads counts { open: 1, done: 5, total: 6 }
    root.querySelector('[data-act="refresh"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.match(root.textContent, /Open 1/);
    assert.match(root.textContent, /Done 5/);
    assert.match(root.textContent, /All 6/);

    // Next refresh omits res.counts while filtered to 'open' — must not zero out Done count
    root.querySelector('[data-act="refresh"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.match(root.textContent, /Open 1/);
    assert.match(root.textContent, /Done 5/);
    assert.match(root.textContent, /All 6/);

    cleanup();
  } finally {
    hooks.deregister();
    delete globalThis.__notesEdgeResponses;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
  }
});

test('storefront note dialog keeps submit locked if reopened while a submission is in flight', async () => {
  for (const [rel, expectedPage] of [
    ['build/app/index.html', '/'],
    ['build/app/menu/index.html', '/menu/'],
  ]) {
    const file = join(root, rel);
    assert.ok(existsSync(file), `${rel} must exist after build`);
    const html = readFileSync(file, 'utf8');
    const dom = new JSDOM(html, {
      runScripts: 'outside-only',
      url: `https://lunabitesanddelights.test${expectedPage}`,
    });
    const { window } = dom;
    const { document } = window;
    let resolveFetch;
    let fetchCount = 0;
    window.fetch = (url, init) => {
      if (!init || init.method !== 'POST') {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }
      fetchCount += 1;
      return new Promise((resolve) => {
        resolveFetch = () => resolve({ ok: true, json: async () => ({ result: { ok: true } }) });
      });
    };

    window.eval(bundleScriptOf(html, rel));

    const openBtn = document.querySelector('[data-open-note]');
    const closeBtn = document.querySelector('[data-note-close]');
    const form = document.querySelector('[data-note-form]');
    const done = document.querySelector('[data-note-done]');
    const msg = document.querySelector('[data-note-message]');
    const send = document.querySelector('[data-note-send]');

    openBtn.click();
    msg.value = 'First note in flight';
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    assert.equal(fetchCount, 1);
    assert.equal(send.disabled, true);

    // Close and reopen while fetch is still pending
    closeBtn.click();
    openBtn.click();
    assert.equal(send.disabled, true, `${rel}: reopening during in-flight submit must keep Send disabled`);
    assert.equal(send.textContent, 'Sending...');
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    assert.equal(fetchCount, 1, `${rel}: must not allow a second overlapping submit`);

    // Resolve in-flight request, then reopen cleanly for a fresh note
    resolveFetch();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(form.hidden, true);
    assert.equal(done.hidden, false);

    closeBtn.click();
    openBtn.click();
    assert.equal(form.hidden, false);
    assert.equal(done.hidden, true);
    assert.equal(send.disabled, false);
    assert.equal(send.textContent, 'Send note');

    dom.window.close();
  }
});

test('storefront and menu note dialogs pass an AbortSignal to fetch so stalled requests time out', () => {
  for (const rel of ['build/app/index.html', 'build/app/menu/index.html']) {
    const html = readFileSync(join(root, rel), 'utf8');
    const dom = new JSDOM(html, { url: 'https://lunabitesanddelights.web.app/', runScripts: 'outside-only' });
    const { window } = dom;
    const { document } = window;
    let capturedSignal = null;
    window.fetch = (_url, opts) => {
      capturedSignal = opts?.signal ?? null;
      return new Promise(() => {});
    };

    window.eval(bundleScriptOf(html, rel));
    document.querySelector('[data-open-note]').click();
    document.querySelector('[data-note-message]').value = 'Checking abort signal';
    document.querySelector('[data-note-form]').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

    assert.ok(capturedSignal && typeof capturedSignal.aborted === 'boolean', `${rel}: fetch must receive an AbortSignal`);
    dom.window.close();
  }
});

test('L4: kiosk receipt feedback resets its sending flag on the success path', async () => {
  // Structural pin: the success branch must reset sending/button exactly like
  // the catch branch (and the storefront twin), or a bfcache restore wedges a
  // disabled "SENDING..." button. The receipt page itself is exercised by the
  // emulator E2E; this pins the reset so it cannot silently regress.
  const src = readFileSync(new URL('../../app/src/kiosk/feedback.ts', import.meta.url), 'utf8');
  const successIdx = src.indexOf('formEl.hidden = true;');
  assert.ok(successIdx > 0, 'success branch hides the form');
  const successBranch = src.slice(successIdx, src.indexOf('} catch', successIdx));
  assert.match(successBranch, /sending = false;/, 'success resets the sending flag');
  assert.match(successBranch, /sendBtn\.disabled = false;/, 'success re-enables the button');
  assert.match(successBranch, /sendBtn\.textContent = 'SEND NOTE';/, 'success restores the button label');
  assert.match(src, /} catch \(err: unknown\) \{[\s\S]*?sending = false;/, 'the catch branch resets too (parity)');
});

test('applyNoteToggleState preserves fresh tab state when a note toggle finishes after a tab switch', async () => {
  const { applyNoteToggleState } = await import('../../app/src/staff/notes.ts');
  const note = {
    id: 'n1',
    category: 'bug',
    message: 'Test note',
    contact: '',
    page: '/',
    orderNumber: '',
    viewport: '390x844',
    status: 'done',
    telegramSent: true,
    createdAt: '2026-12-03T04:00:00.000Z',
    resolvedAt: null,
    resolvedBy: null,
  };
  const stateAfterSwitch = {
    filter: 'done',
    notes: [note],
    counts: { open: 0, done: 1, total: 1 },
  };
  const staleResult = applyNoteToggleState(stateAfterSwitch, 'n1', 'done', true);
  assert.equal(staleResult.shouldRefetch, true);
  assert.deepEqual(staleResult.next, stateAfterSwitch);

  const openState = {
    filter: 'open',
    notes: [{ ...note, status: 'open' }],
    counts: { open: 1, done: 0, total: 1 },
  };
  const freshResult = applyNoteToggleState(openState, 'n1', 'done', false);
  assert.equal(freshResult.shouldRefetch, false);
  assert.equal(freshResult.next.notes.length, 0);
  assert.deepEqual(freshResult.next.counts, { open: 0, done: 1, total: 1 });
});
