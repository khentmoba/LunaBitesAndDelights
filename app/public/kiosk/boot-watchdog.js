// Kiosk boot watchdog (classic script, CSP script-src 'self' — an inline
// watchdog would be blocked by the Content-Security-Policy).
//
// Kiosk pages are separate documents loading hashed /_astro/*.js modules. A
// phone left open across a deploy (or a browser-evicted chunk) used to get a
// dead page — inert buttons, no message, no reload path — on the one surface
// whose entire job is taking an order. This script arms an 8s timer: if the
// page has not signalled readiness by then, a tappable "tap to reload"
// banner appears. Readiness is signalled by kiosk/boot.ts, which every page
// module imports first — NOT by the shared layout chunk: Astro builds the
// layout and each page as separate chunks, so a page-chunk-only failure must
// still trip the watchdog (review round 2, D5). As a second signal this
// script itself captures `/_astro/` script resource errors in the capture
// phase (resource-load errors never reach the bubble-phase `error` listener
// the runtime tripwire uses) and shows the banner immediately; a late boot
// still dismisses it via the poll below. Navigations are network-first in
// the kiosk service worker, so a reload always brings fresh chunks.
//
// The failure is also recorded on the same bounded localStorage trail the
// runtime-error tripwire uses (format mirrored from kiosk/runtime-errors.ts:
// {at, kind, page, message, source}, capped at 5, pathname only) so the next
// staff sign-in gate surfaces it. Never throws: diagnostics must not become
// a failure mode of their own.
(function () {
  var TIMEOUT_MS = 8000;
  var TRIAL_KEY = 'luna.lastRuntimeError';
  var banner = null;

  function recordFailure() {
    try {
      var raw = localStorage.getItem(TRIAL_KEY);
      var trail = [];
      if (raw) {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) trail = parsed;
      }
      trail.unshift({
        at: Date.now(),
        kind: 'error',
        page: location.pathname,
        message: 'Boot watchdog: page script failed to load',
        source: '',
      });
      localStorage.setItem(TRIAL_KEY, JSON.stringify(trail.slice(0, 5)));
    } catch (e) {
      // Storage unavailable (private mode/quota): diagnostics stay console-only.
    }
  }

  function showBanner() {
    if (banner || !document.body) return;
    banner = document.createElement('div');
    banner.setAttribute('data-boot-error', '');
    banner.setAttribute('role', 'alert');
    banner.style.cssText =
      'position:fixed;inset:auto 16px calc(16px + env(safe-area-inset-bottom)) 16px;z-index:9999;' +
      'display:flex;align-items:center;gap:12px;padding:14px 16px;border-radius:8px;' +
      'background:#FFFAFB;color:#2A0F1E;box-shadow:0 14px 26px -8px rgb(179 14 82 / .16);' +
      'font:500 14px/1.4 system-ui,sans-serif';
    var text = document.createElement('span');
    text.style.cssText = 'flex:1';
    text.textContent = "This page didn't load. Tap reload to try again.";
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Reload';
    btn.style.cssText =
      'flex:none;min-height:44px;padding:0 20px;border:0;border-radius:6px;' +
      'background:#D91566;color:#fff;font:700 14px/1 system-ui,sans-serif;cursor:pointer';
    btn.addEventListener('click', function () {
      location.reload();
    });
    banner.appendChild(text);
    banner.appendChild(btn);
    document.body.appendChild(banner);
  }

  function hideBanner() {
    if (banner) {
      banner.remove();
      banner = null;
    }
  }

  var poll = setInterval(function () {
    if (window.__lunaKioskBooted) {
      clearInterval(poll);
      hideBanner();
    }
  }, 250);

  // Resource-load errors for hashed chunks: capture phase is required
  // (these events do not bubble). Any failed /_astro/ script means some
  // module this page needs is missing — show the banner immediately rather
  // than waiting out the timer.
  window.addEventListener(
    'error',
    function (e) {
      var target = e.target;
      if (!target || target.tagName !== 'SCRIPT') return;
      var src = target.getAttribute('src') || '';
      if (!src.includes('/_astro/')) return;
      if (window.__lunaKioskBooted) return;
      console.error('[luna] boot watchdog: chunk failed to load: ' + src);
      recordFailure();
      showBanner();
    },
    true,
  );

  setTimeout(function () {
    if (window.__lunaKioskBooted) return;
    console.error('[luna] boot watchdog: page script did not load on ' + location.pathname);
    recordFailure();
    showBanner();
  }, TIMEOUT_MS);
})();
