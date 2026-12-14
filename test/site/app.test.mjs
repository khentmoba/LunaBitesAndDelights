import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { pagePairs, kernPairsFile } from '../../tool/kern_pairs.mjs';

/// The storefront's behaviour script is the built bundle each page references
/// with <script type="module" src="/_astro/...">: the sticky bar, the scroll
/// reveals, the map/street-view swap, the tally, and the menu-overrides fetch.
/// The tiny lite probe (<script src="/lite-probe.js">, render-blocking in
/// <head>) flags weak devices before the stylesheet loads; jsdom does not run
/// page scripts, so these tests eval the built bundles themselves and supply
/// that flag when a test needs it. A selector that stopped matching the
/// markup would fail silently in production otherwise.
///
/// These tests run the built `build/app/index.html` and `build/app/menu/index.html`
/// (run `npm run build --prefix app` first) through their real scripts, so they
/// fail if either the script or the markup it depends on drifts.

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const storefrontPath = join(root, 'build', 'app', 'index.html');
const menuPagePath = join(root, 'build', 'app', 'menu', 'index.html');
assert.ok(
  existsSync(storefrontPath) && existsSync(menuPagePath),
  'build/app/index.html missing — run `npm --prefix app run build` first',
);
const storefront = readFileSync(storefrontPath, 'utf8');
const menuPage = readFileSync(menuPagePath, 'utf8');

const pages = { index: storefront, menu: menuPage };

function inlineStyleOf(html) {
  const m = html.match(/<style>([\s\S]*?)<\/style>/);
  return m ? m[1] : '';
}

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

/// Boots the storefront in jsdom with the browser features app.js probes.
///
/// jsdom ships no `matchMedia` and no `IntersectionObserver`, so both are stubbed
/// here — which is also how the fallback branches get exercised.
function load({
  page = 'index',
  reducedMotion = false,
  intersectionObserver = true,
  lite = false,
} = {}) {
  const dom = new JSDOM(pages[page], {
    runScripts: 'outside-only',
    url: 'https://lunabitesanddelights.test/',
  });
  const { window } = dom;

  window.matchMedia = (query) => ({
    matches: reducedMotion && query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  });

  const observers = [];
  if (intersectionObserver) {
    window.IntersectionObserver = class {
      constructor(callback, options) {
        this.callback = callback;
        this.options = options;
        this.watched = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(element) {
        this.watched.push(element);
      }
      unobserve() {}
      disconnect() {
        this.disconnected = true;
      }
      takeRecords() {
        return [];
      }
    };
  }

  if (lite) window.document.documentElement.setAttribute('data-lite', '');
  window.eval(bundleScriptOf(pages[page], page === 'index' ? 'index.html' : 'menu/index.html'));
  return { window, observers };
}

/// jsdom's `scrollY` is read-only, so the scroll position is faked per test.
function scrollTo(window, value) {
  Object.defineProperty(window, 'scrollY', {
    value,
    configurable: true,
    writable: true,
  });
  window.dispatchEvent(new window.Event('scroll'));
}

test('both pages ship their behaviour as a built bundle with no executable inline script', () => {
  for (const [name, html] of Object.entries(pages)) {
    const js = bundleScriptOf(html, name);
    assert.ok(js.length > 100, `${name} bundle must carry its behaviour script`);
    assert.doesNotMatch(html, /\?v=\d+/, `${name} must not carry cache-busting query strings`);
    // Strict CSP (no 'unsafe-inline'): the only inline scripts allowed are
    // non-executable data blocks (JSON-LD, speculation rules).
    for (const mm of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = mm[1];
      if (/\bsrc\s*=/.test(attrs)) continue;
      if (/\btype\s*=\s*["'](application\/ld\+json|speculationrules)["']/i.test(attrs)) continue;
      assert.equal(mm[2].trim(), '', `${name}: executable inline <script> violates strict script-src CSP`);
    }
  }
});

test('inline style blocks have valid balanced CSS', () => {
  const checkBalanced = (css, name) => {
    const open = (css.match(/\{/g) || []).length;
    const close = (css.match(/\}/g) || []).length;
    assert.ok(open > 10, `${name} must contain CSS rules`);
    assert.equal(open, close, `${name} must have balanced braces`);
    assert.match(css, /\{[^{}]*:[^{}]+\}/, `${name} must contain valid property:value declarations`);
  };
  for (const [name, html] of Object.entries(pages)) {
    const css = inlineStyleOf(html);
    assert.ok(css.length > 0, `${name} must have inline <style>`);
    checkBalanced(css, `${name} inline <style>`);
  }
});

test('the menu page keeps the bar and reveal behaviour', () => {
  const { window } = load({ page: 'menu' });
  const doc = window.document;

  const bar = doc.querySelector('.bar');
  assert.ok(bar, 'menu/index.html must keep a .bar for the sticky state');
  assert.ok(
    doc.querySelector('.slip--menu'),
    'menu/index.html must keep .slip--menu for the reveal',
  );
  assert.ok(
    doc.querySelector('.slip--menu .menu__cols'),
    'menu/index.html must keep .menu__cols inside .slip--menu for the reveal',
  );
  assert.equal(
    doc.documentElement.classList.contains('js-motion'),
    true,
    'the menu page engages the reveal styles',
  );

  scrollTo(window, 200);
  assert.equal(bar.classList.contains('is-stuck'), true, 'the bar sticks here too');
});

test('the bar only sticks once the page has scrolled', () => {
  const { window } = load();
  const bar = window.document.querySelector('.bar');
  assert.ok(bar, 'index.html must keep a .bar for the sticky state');
  assert.equal(bar.classList.contains('is-stuck'), false, 'unstuck at the top');

  scrollTo(window, 200);
  assert.equal(bar.classList.contains('is-stuck'), true, 'sticks once scrolled');

  scrollTo(window, 0);
  assert.equal(bar.classList.contains('is-stuck'), false, 'releases at the top');
});

test('reduced motion hides nothing and writes no reveal state', () => {
  const { window } = load({ reducedMotion: true });
  const doc = window.document;

  assert.equal(
    doc.documentElement.classList.contains('js-motion'),
    false,
    'the reveal styles must never engage under reduced motion',
  );
  assert.equal(
    doc.querySelector('.slip--hero .field').style.getPropertyValue('--w'),
    '',
    'the handwritten lines keep their natural order',
  );
  assert.equal(
    doc.querySelector('.slip--menu').classList.contains('is-in'),
    false,
    'the menu stays visible through the stylesheet, not a reveal class',
  );
});

test('without IntersectionObserver the menu and photos appear at once', () => {
  const { window } = load({ intersectionObserver: false });
  const doc = window.document;

  assert.equal(doc.documentElement.classList.contains('js-motion'), true);
  assert.equal(
    doc.querySelector('.slip--menu').classList.contains('is-in'),
    true,
    'the menu is revealed without waiting for a scroll',
  );
  assert.equal(doc.querySelector('.window').classList.contains('is-in'), true);
});

test('with IntersectionObserver the reveal waits for the section to arrive', () => {
  const { window, observers } = load();
  const doc = window.document;
  const menu = doc.querySelector('.slip--menu');

  assert.equal(
    menu.classList.contains('is-in'),
    false,
    'nothing is revealed before it is seen',
  );
  assert.equal(observers.length, 2, 'the menu and the photo wall are watched');

  // The watch targets, not just the count, and anchored to their section: app.js
  // falls back to the target when its watch selector misses, so a renamed or
  // relocated .menu__cols would still fire on the wrong element.
  assert.equal(
    observers[0].watched[0],
    doc.querySelector('.slip--menu .menu__cols'),
    'the menu is watched through .menu__cols inside .slip--menu',
  );
  assert.equal(
    observers[1].watched[0],
    doc.querySelector('.window .window__wall'),
    'the photo wall is watched through .window__wall inside .window',
  );

  const [menuObserver] = observers;
  menuObserver.callback([{ isIntersecting: true }], menuObserver);

  assert.equal(menu.classList.contains('is-in'), true);
  assert.equal(
    menuObserver.disconnected,
    true,
    'the observer stops once it has done its job',
  );
});

test('a section that never intersects stays unrevealed', () => {
  const { window, observers } = load();
  const menu = window.document.querySelector('.slip--menu');

  observers[0].callback([{ isIntersecting: false }], observers[0]);

  assert.equal(menu.classList.contains('is-in'), false);
  assert.equal(observers[0].disconnected, false, 'still watching');
});

test('the map and street view swap one at a time', () => {
  const { window } = load();
  const doc = window.document;
  const mapTab = doc.querySelector('[data-show="map"]');
  const streetTab = doc.querySelector('[data-show="street"]');
  const mapPanel = doc.querySelector('[data-panel="map"]');
  const streetPanel = doc.querySelector('[data-panel="street"]');

  assert.equal(doc.documentElement.classList.contains('js-view'), true);
  assert.equal(mapTab.getAttribute('aria-pressed'), 'true', 'map is the default');
  assert.equal(streetTab.getAttribute('aria-pressed'), 'false');
  assert.equal(mapPanel.classList.contains('is-active'), true);
  assert.equal(streetPanel.classList.contains('is-active'), false);

  streetTab.dispatchEvent(new window.Event('click', { bubbles: true }));
  assert.equal(streetTab.getAttribute('aria-pressed'), 'true');
  assert.equal(mapTab.getAttribute('aria-pressed'), 'false');
  assert.equal(streetPanel.classList.contains('is-active'), true);
  assert.equal(mapPanel.classList.contains('is-active'), false);

  mapTab.dispatchEvent(new window.Event('click', { bubbles: true }));
  assert.equal(mapTab.getAttribute('aria-pressed'), 'true');
  assert.equal(mapPanel.classList.contains('is-active'), true);
  assert.equal(streetPanel.classList.contains('is-active'), false);
});

test('a weak device keeps every line visible and starts no observers', () => {
  const { window, observers } = load({ lite: true });
  const doc = window.document;

  assert.equal(doc.documentElement.classList.contains('js-motion'), false);
  assert.equal(doc.querySelector('.slip--hero .field').style.getPropertyValue('--w'), '');
  assert.equal(observers.length, 0, 'no IntersectionObserver work on a weak device');
  assert.equal(doc.querySelector('.slip--menu').classList.contains('is-in'), false);
});

test('both pages flag weak devices before the stylesheet', () => {
  for (const [name, html] of Object.entries(pages)) {
    // The probe is now an external render-blocking script (/lite-probe.js)
    // loaded before the inline stylesheet so data-lite is set before first
    // paint — the same ordering guarantee the old inline probe provided.
    assert.match(html, /<script src="\/lite-probe\.js"><\/script>/, `${name} must load /lite-probe.js`);
    const probe = readFileSync(join(root, 'build', 'app', 'lite-probe.js'), 'utf8');
    assert.match(probe, /data-lite/, `${name} probe must set data-lite`);
    assert.match(probe, /navigator\.connection/, `${name} probe must check the connection`);
    assert.ok(
      html.indexOf('/lite-probe.js') < html.indexOf('<style>'),
      `${name} must flag weak devices before inline styles`,
    );
  }
});

test('font preloads match the inline stylesheet so each font is fetched once', () => {
  for (const [name, html] of Object.entries(pages)) {
    const preload = html.match(/<link rel="preload" href="([^"]+\.woff2[^"]*)" as="font"/);
    assert.ok(preload, `${name} must preload the display font`);
    assert.ok(
      inlineStyleOf(html).includes(`url('${preload[1]}')`),
      `${name} preload must point at the exact URL in inline <style>`,
    );
  }
});

test('the hero logo is responsive and the hidden bar logo is not preloaded', () => {
  assert.doesNotMatch(storefront, /rel="preload"[^>]*luna-logo-320\.webp/);
  assert.match(
    storefront,
    /class="slip__logo"[^>]*srcset="\/img\/luna-logo-320\.webp 320w, \/img\/luna-logo-640\.webp 640w"/,
  );
  assert.match(storefront, /sizes="\(max-width: 700px\) 112px, 236px"/);
});

test('the street view embed is fetched only when its tab is chosen', () => {
  const { window } = load();
  const doc = window.document;
  const frame = doc.querySelector('[data-panel="street"] iframe');
  assert.ok(frame, 'the street view iframe stays in the markup');
  assert.equal(frame.getAttribute('src'), null, 'no map request on a slow first visit');
  const deferred = frame.getAttribute('data-src') ?? '';
  assert.match(deferred, /^https:\/\/www\.google\.com\/maps\/embed/);

  doc.querySelector('[data-show="street"]').dispatchEvent(new window.Event('click', { bubbles: true }));
  assert.equal(frame.getAttribute('src'), deferred, 'choosing the tab starts the embed');

  doc.querySelector('[data-show="map"]').dispatchEvent(new window.Event('click', { bubbles: true }));
  assert.equal(frame.getAttribute('src'), deferred, 'switching back does not refetch it');
});

test('without script the street view still offers a way out', () => {
  assert.match(storefront, /<noscript>[\s\S]*Open street view in Maps[\s\S]*<\/noscript>/);
});

test('staff login link remains visible in the header and is not hidden in CSS', () => {
  assert.match(storefront, /<a class="bar__staff" href="\/staff\/">Staff login<\/a>/);
  assert.match(menuPage, /<a class="bar__staff" href="\/staff\/">Staff login<\/a>/);
  for (const [name, html] of Object.entries(pages)) {
    assert.doesNotMatch(inlineStyleOf(html), /\.bar__staff\s*\{[^}]*display:\s*none/, `${name} must not hide .bar__staff`);
  }
});

test('the bar publishes its measured height to --bar-h for scroll-margin-top', () => {
  const { window } = load();
  const doc = window.document;
  const bar = doc.querySelector('.bar');
  bar.getBoundingClientRect = () => ({ height: 110 });
  window.dispatchEvent(new window.Event('resize'));

  assert.equal(doc.documentElement.style.getPropertyValue('--bar-h'), '110px');
  assert.match(inlineStyleOf(storefront), /scroll-margin-top:\s*calc\(var\(--bar-h,/);
});

test('the hero, bar, and footer logos share the 240px AVIF sized for the hero slot', () => {
  for (const [name, html] of Object.entries(pages)) {
    assert.doesNotMatch(html, /luna-logo-320\.avif/, `${name} must not fetch the larger 320px AVIF`);
    assert.match(html, /<source srcset="\/img\/luna-logo-240\.avif" type="image\/avif">/, `${name} bar/footer logo uses the 240px AVIF`);
  }
  assert.match(storefront, /<source srcset="\/img\/luna-logo-240\.avif 240w, \/img\/luna-logo-640\.avif 640w" sizes="\(max-width: 700px\) 112px, 236px"/);
});

test('the pruned Bricolage kerning covers every character pair the pages render', () => {
  const covered = new Set(JSON.parse(readFileSync(kernPairsFile, 'utf8')));
  const missing = pagePairs([storefront, menuPage]).filter((pair) => !covered.has(pair));
  assert.deepEqual(
    missing,
    [],
    'page copy gained character pairs the pruned font may not kern: run `node tool/kern_pairs.mjs` then `python tool/prune_kerning.py`',
  );
});

test('both pages define metric-matched fallback fonts and avoid high fetchpriority on mobile-below-fold hero photo', () => {
  for (const [name, html] of Object.entries(pages)) {
    const css = inlineStyleOf(html);
    assert.match(css, /font-family:'Bricolage Fallback'[^}]*size-adjust:107%;ascent-override:87%;descent-override:25%;line-gap-override:0%/, `${name} must define metric-matched Bricolage Fallback`);
    assert.match(css, /font-family:'Caveat Fallback'[^}]*size-adjust:71\.4%;ascent-override:135%;descent-override:40%;line-gap-override:0%/, `${name} must define metric-matched Caveat Fallback`);
    assert.match(css, /--print:'Bricolage Grotesque','Bricolage Fallback'/, `${name} must wire Bricolage Fallback in --print`);
    assert.match(css, /--hand:'Caveat','Caveat Fallback'/, `${name} must wire Caveat Fallback in --hand`);
  }
  assert.doesNotMatch(
    storefront,
    /<figure class="snap snap--hero">[\s\S]*?fetchpriority="high"[\s\S]*?<\/figure>/,
    'desktop preload already prioritizes shawarma-wrap.avif; mobile should not mark it fetchpriority=high',
  );
});

test('marking rows fills the tally and builds the kiosk link with those picks', () => {
  const { window } = load();
  const doc = window.document;
  const tally = doc.getElementById('tally');
  const row = (name) => [...doc.querySelectorAll('.row')].find((r) => r.querySelector('.row__name').textContent.trim() === name);

  assert.equal(tally.classList.contains('is-open'), false, 'hidden until something is marked');
  for (const name of ['Shawarma Wrap', 'Burger with Egg', 'Large Fries']) {
    const box = row(name).querySelector('.row__tick input');
    box.checked = true;
    box.dispatchEvent(new window.Event('change', { bubbles: true }));
  }

  assert.equal(tally.classList.contains('is-open'), true);
  assert.equal(doc.querySelector('.tally__count').textContent, '3');
  assert.equal(doc.querySelector('.tally__total').textContent, '₱220');
  assert.equal(
    doc.querySelector('.tally .stamp').getAttribute('href'),
    '/kiosk/menu/?pick=s1%23Solo&pick=f3&pick=b4',
    'the link stops at the kiosk menu, never at checkout',
  );

  doc.querySelector('.tally__clear').dispatchEvent(new window.Event('click', { bubbles: true }));
  assert.equal(tally.classList.contains('is-open'), false);
  assert.equal(doc.querySelectorAll('.row__tick input:checked').length, 0);
  assert.equal(doc.querySelector('.tally .stamp').getAttribute('href'), '/kiosk/menu/');
});

test('a section-only pick opens the tally without a misleading ₱0 (audit BUG-1)', () => {
  const { window } = load();
  const doc = window.document;
  const sectionRow = [...doc.querySelectorAll('.row')].find(
    (r) => r.querySelector('.row__name').textContent.trim() === 'Coolers, solo · 8 flavors',
  );
  assert.ok(sectionRow, 'the @drinks section row exists on the board');
  const box = sectionRow.querySelector('.row__tick input');
  box.checked = true;
  box.dispatchEvent(new window.Event('change', { bubbles: true }));

  // The pick still navigates (kiosk resolves it to a choice sheet) and the
  // tally opens, but the live status must not claim "1 marked, ₱0" while the
  // row shows ₱39: the section is reported as a section to choose below.
  assert.equal(doc.querySelector('#tally').classList.contains('is-open'), true);
  assert.match(doc.querySelector('.tally .stamp').getAttribute('href'), /pick=%40drinks/);
  const status = doc.getElementById('tally-status').textContent;
  assert.match(status, /1 section to choose below/, `status must name the section pick, got: ${status}`);
  assert.doesNotMatch(status, /marked, ₱0/, 'status must not imply the marked section costs nothing');

  // Mixed picks: the priced count/total stay exact and the section is named.
  const wrap = [...doc.querySelectorAll('.row')].find(
    (r) => r.querySelector('.row__name').textContent.trim() === 'Shawarma Wrap',
  );
  const wrapBox = wrap.querySelector('.row__tick input');
  wrapBox.checked = true;
  wrapBox.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.match(doc.getElementById('tally-status').textContent, /1 priced, ₱60, 1 section to choose below/);
  assert.equal(doc.querySelector('.tally__total').textContent, '₱60');
});

test('tapping a dish name opens its photo, one at a time, without marking it', () => {
  const { window } = load();
  const doc = window.document;
  const [first, second] = doc.querySelectorAll('.row__peek');

  first.dispatchEvent(new window.Event('click', { bubbles: true }));
  const photo = first.closest('.row').querySelector('.row__photo');
  assert.equal(first.getAttribute('aria-expanded'), 'true');
  assert.equal(first.getAttribute('aria-controls'), photo.id);
  assert.equal(photo.classList.contains('is-open'), true);
  assert.equal(photo.querySelector('img').getAttribute('src'), '/kiosk/images/poster_shawarma_wrap.webp');
  assert.equal(first.closest('.row').querySelector('input').checked, false, 'peeking never marks');

  second.dispatchEvent(new window.Event('click', { bubbles: true }));
  assert.equal(first.getAttribute('aria-expanded'), 'false', 'the first photo closes');
  assert.equal(photo.classList.contains('is-open'), false);

  second.dispatchEvent(new window.Event('click', { bubbles: true }));
  assert.equal(second.getAttribute('aria-expanded'), 'false', 'a second tap closes it');
});

test('every menu row carries a kiosk pick and a photo path', () => {
  const doc = new JSDOM(storefront).window.document;
  const rows = doc.querySelectorAll('.slip--menu .row');
  assert.ok(rows.length > 50);
  for (const row of rows) {
    assert.match(row.getAttribute('data-pick') ?? '', /^(@\w+|[\w]+(#.+)?)$/);
    assert.match(row.getAttribute('data-photo') ?? '', /^images\/[\w-]+\.webp$/);
  }
});

test('notice pages render expected headings, links, and inline styles', () => {
  const cases = [
    { file: join(root, 'build', 'app', '404.html'), heading: 'Page not found', links: ['/kiosk/menu/', '/menu/', '/'] },
    { file: join(root, 'build', 'app', 'payment', 'cancel', 'index.html'), heading: 'GCash payment cancelled', links: ['/kiosk/gcash/', '/kiosk/menu/', '/'] },
    { file: join(root, 'build', 'app', 'payment', 'success', 'index.html'), heading: 'GCash payment received', links: ['/kiosk/gcash/', '/kiosk/menu/', '/'] },
  ];
  for (const c of cases) {
    const html = readFileSync(c.file, 'utf8');
    const doc = new JSDOM(html).window.document;
    assert.equal(doc.querySelector('h1')?.textContent, c.heading);
    assert.equal(doc.querySelector('link[rel="icon"]')?.getAttribute('href'), '/img/favicon-32.png');
    assert.deepEqual([...doc.querySelectorAll('.actions a')].map((a) => a.getAttribute('href')), c.links);
    // The payment pages' first link is the guarded resume action: it stays
    // hidden until the page script confirms a durable GCash handoff, so the
    // static render never strands a shopper without a receipt path — nor
    // offers one to visitors who never paid.
    const resume = doc.querySelector('[data-resume]');
    if (resume) {
      assert.equal(resume.hasAttribute('hidden'), true, `${c.file} hides the resume link until a handoff is confirmed`);
      assert.match(html, /\[data-resume\]\[hidden\]\{display:none\}/, `${c.file} keeps the hidden rule that defeats .btn's display:flex`);
    } else {
      assert.ok(c.links[0] !== '/kiosk/gcash/', `${c.file} unexpectedly lost its resume link`);
    }
    assert.ok(inlineStyleOf(html).includes('.card{'), `${c.file} keeps inline card styles`);
  }
});

test('the receipt uses the server-priced line items returned by placeOrder', () => {
  const orderSrc = readFileSync(join(root, 'app', 'src', 'kiosk', 'order.ts'), 'utf8');
  const submitSrc = readFileSync(join(root, 'app', 'src', 'kiosk', 'checkout-submit.ts'), 'utf8');
  assert.match(orderSrc, /items\?: OrderItem\[\]/, 'placeOrder exposes the server-priced items');
  assert.match(orderSrc, /items: res\.items/, 'the callable response supplies those items');
  assert.match(submitSrc, /serverItems = result\.items/, 'checkout submit keeps them for the receipt');
  assert.match(submitSrc, /items: receiptItems/, 'the receipt renders them, not the client cart');
});

test('checkout disables GCash as coming soon and keeps Cash active', () => {
  const html = readFileSync(join(root, 'build', 'app', 'kiosk', 'checkout', 'index.html'), 'utf8');
  const doc = new JSDOM(html).window.document;
  const cash = doc.querySelector('.co-tile[data-group="pay"][data-value="Cash"]');
  const gcash = doc.querySelector('.co-tile[data-group="pay"][data-value="GCash"]');
  assert.ok(cash, 'Cash tile exists');
  assert.equal(cash.hasAttribute('disabled'), false);
  assert.ok(gcash, 'GCash tile exists');
  assert.equal(gcash.hasAttribute('disabled'), true);
  assert.equal(gcash.getAttribute('aria-disabled'), 'true');
  assert.match(gcash.textContent ?? '', /COMING SOON/);
});

function walkHtmlFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkHtmlFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.html')) out.push(full);
  }
  return out;
}

test('every local asset URL in built HTML resolves to a file in build/app', () => {
  const buildDir = join(root, 'build', 'app');
  const htmlFiles = walkHtmlFiles(buildDir);
  assert.ok(htmlFiles.length > 0, 'no built HTML files found under build/app');
  const missing = [];

  const checkUrl = (htmlFile, rawUrl) => {
    if (!rawUrl) return;
    const trimmed = rawUrl.trim();
    if (!trimmed || /^(?:https?:|data:|mailto:|tel:|\/\/|#)/i.test(trimmed)) return;
    const clean = trimmed.split(/[?#]/)[0];
    if (!clean) return;
    const target = clean.startsWith('/')
      ? resolve(buildDir, `.${clean}`)
      : resolve(dirname(htmlFile), clean);
    if (!existsSync(target)) {
      missing.push(`${relative(buildDir, htmlFile).replace(/\\/g, '/')} -> ${trimmed}`);
    }
  };

  for (const htmlFile of htmlFiles) {
    const doc = new JSDOM(readFileSync(htmlFile, 'utf8')).window.document;
    for (const el of doc.querySelectorAll('img[src], script[src]')) {
      checkUrl(htmlFile, el.getAttribute('src'));
    }
    for (const el of doc.querySelectorAll('source[srcset], img[srcset]')) {
      const srcset = el.getAttribute('srcset') ?? '';
      for (const part of srcset.split(',')) {
        const url = part.trim().split(/\s+/)[0];
        checkUrl(htmlFile, url);
      }
    }
    for (const el of doc.querySelectorAll('link[href]')) {
      const rel = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
      if (rel.some((r) => ['preload', 'modulepreload', 'stylesheet', 'icon', 'manifest'].includes(r))) {
        checkUrl(htmlFile, el.getAttribute('href'));
      }
    }
  }

  assert.deepEqual(missing, [], `broken local asset URLs in built HTML:\n${missing.join('\n')}`);
});
