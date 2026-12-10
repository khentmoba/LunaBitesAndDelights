// Kiosk service worker: serves immutable bundles, fonts, and menu images
// cache-first and kiosk HTML stale-while-revalidate for near-instant repeat
// loads on slow mobile networks. Leaves luna-staff-* caches untouched.
// This worker shares the /kiosk/ scope with the Flutter retire script
// (sw.js); bump CACHE to v4 so the retired Flutter caches are swept once on
// activate (they can never be reached by sw.js again once this registration
// replaces it).
//
// CACHE DISCIPLINE (A9): bump CACHE (v4 -> v5 -> ...) in the same PR that
// changes anything under /kiosk/fonts/, /kiosk/images/, or /img/. Those paths
// are unhashed and served stale-while-revalidate, so a deploy that changes a
// font or menu image without a bump serves the old bytes on returning devices
// until background revalidation lands. Reviewers: flag a fonts/images/img
// change with no CACHE bump.
const CACHE = 'luna-kiosk-v4';
const MAX_ASSET_ENTRIES = 260;
const MAX_NAV_ENTRIES = 12;
/** Offline fallback shells: an evicted page recovers to the splash instead of Response.error(). */
const OFFLINE_FALLBACKS = ['/kiosk/', '/kiosk/menu/'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(OFFLINE_FALLBACKS).catch(() => {}))
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (k) =>
                !k.startsWith('luna-staff-') &&
                k !== CACHE &&
                // Legacy Flutter kiosk caches (flutter precache etc.): once
                // this worker is registered, the retire script at /kiosk/sw.js
                // can never install again, so sweep them here exactly once.
                (k.startsWith('luna-kiosk-') || k.startsWith('flutter-') || k === 'flutter_service_worker.js'),
            )
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isKioskNav(pathname) {
  if (pathname === '/kiosk/sw.js' || pathname === '/kiosk/kiosk-sw.js' || pathname === '/kiosk/manifest.json') {
    return false;
  }
  // Fonts and menu images live under /kiosk/ too; counting them as pages
  // spent the 12-entry navigation budget on assets and evicted HTML early.
  if (pathname.startsWith('/kiosk/fonts/') || pathname.startsWith('/kiosk/images/')) {
    return false;
  }
  return pathname === '/kiosk' || pathname.startsWith('/kiosk/');
}

function isHashedAsset(pathname) {
  return pathname.startsWith('/_astro/');
}

function isStaticAsset(pathname) {
  return (
    isHashedAsset(pathname) ||
    pathname.startsWith('/kiosk/fonts/') ||
    pathname.startsWith('/kiosk/images/') ||
    pathname.startsWith('/img/')
  );
}

function isCacheableResponse(res) {
  return res.type === 'basic' && res.status === 200 && !res.redirected;
}

async function cacheAndPrune(req, res, isNav) {
  const cache = await caches.open(CACHE);
  await cache.put(req, res);
  const keys = await cache.keys();
  if (isNav) {
    const navKeys = keys.filter((k) => isKioskNav(new URL(k.url).pathname));
    if (navKeys.length > MAX_NAV_ENTRIES) {
      await Promise.all(navKeys.slice(0, navKeys.length - MAX_NAV_ENTRIES).map((k) => cache.delete(k)));
    }
  } else {
    const assetKeys = keys.filter((k) => isStaticAsset(new URL(k.url).pathname));
    if (assetKeys.length > MAX_ASSET_ENTRIES) {
      await Promise.all(assetKeys.slice(0, assetKeys.length - MAX_ASSET_ENTRIES).map((k) => cache.delete(k)));
    }
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;

  if (isStaticAsset(url.pathname)) {
    const hashed = isHashedAsset(url.pathname);
    event.respondWith(
      caches.open(CACHE).then((cache) =>
        cache.match(req).then((hit) => {
          if (hit) {
            if (!hashed) {
              event.waitUntil(
                fetch(req)
                  .then((res) => (isCacheableResponse(res) ? cacheAndPrune(req, res.clone(), false) : undefined))
                  .catch(() => {}),
              );
            }
            return hit;
          }
          return fetch(req).then((res) => {
            if (isCacheableResponse(res)) {
              event.waitUntil(cacheAndPrune(req, res.clone(), false).catch(() => {}));
            }
            return res;
          });
        }),
      ),
    );
    return;
  }

  if (req.mode === 'navigate' && isKioskNav(url.pathname)) {
    event.respondWith(
      caches.open(CACHE).then((cache) =>
        fetch(req)
          .then((res) => {
            if (isCacheableResponse(res)) {
              event.waitUntil(cacheAndPrune(req, res.clone(), true).catch(() => {}));
            }
            return res;
          })
          .catch(() =>
            cache
              .match(req)
              .then((hit) => hit ?? cache.match(req, { ignoreSearch: true }))
              .then(async (fallback) => {
                if (fallback) return fallback;
                for (const shell of OFFLINE_FALLBACKS) {
                  const hit = await cache.match(shell, { ignoreSearch: true });
                  if (hit) return hit;
                }
                return Response.error();
              }),
          ),
      ),
    );
  }
});
