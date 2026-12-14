// Kiosk service worker: serves immutable bundles, fonts, and menu images
// cache-first and kiosk HTML stale-while-revalidate for near-instant repeat
// loads on slow mobile networks. Leaves luna-staff-* caches untouched.
// This worker shares the /kiosk/ scope with the Flutter retire script
// (sw.js); bump CACHE to v4 so the retired Flutter caches are swept once on
// activate (they can never be reached by sw.js again once this registration
// replaces it).
//
// CACHE DISCIPLINE (A9): bump CACHE (v5 -> v6 -> ...) in the same PR that
// changes anything under /kiosk/fonts/, /kiosk/images/, or /img/. Those paths
// are unhashed and served stale-while-revalidate, so a deploy that changes a
// font or menu image without a bump serves the old bytes on returning devices
// until background revalidation lands. Reviewers: flag a fonts/images/img
// change with no CACHE bump.
const CACHE = 'luna-kiosk-v7';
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

// M5: approximate per-class entry counts kept in worker memory so the common
// path (put well under the cap) skips the O(n) cache.keys() enumeration +
// URL parse per write — browsing ~100 menu images made every SWR revalidation
// re-enumerate the whole cache. Counts seed lazily from one enumeration on
// first use; the hard caps below stay the backstop when a count crosses.
let navCount = null;
let assetCount = null;

async function seedCounts(cache) {
  if (navCount !== null && assetCount !== null) return;
  const keys = await cache.keys();
  let nav = 0;
  let assets = 0;
  for (const k of keys) {
    const pathname = new URL(k.url).pathname;
    if (isKioskNav(pathname)) nav++;
    else if (isStaticAsset(pathname)) assets++;
  }
  if (navCount === null) navCount = nav;
  if (assetCount === null) assetCount = assets;
}

async function pruneNavIfNeeded(cache) {
  if (navCount !== null && navCount <= MAX_NAV_ENTRIES) return;
  const keys = await cache.keys();
  const navKeys = keys.filter((k) => isKioskNav(new URL(k.url).pathname));
  navCount = navKeys.length;
  if (navKeys.length > MAX_NAV_ENTRIES) {
    const excess = navKeys.length - MAX_NAV_ENTRIES;
    await Promise.all(navKeys.slice(0, excess).map((k) => cache.delete(k)));
    navCount = MAX_NAV_ENTRIES;
  }
}

async function pruneAssetsIfNeeded(cache) {
  if (assetCount !== null && assetCount <= MAX_ASSET_ENTRIES) return;
  const keys = await cache.keys();
  const assetKeys = keys.filter((k) => isStaticAsset(new URL(k.url).pathname));
  assetCount = assetKeys.length;
  if (assetKeys.length > MAX_ASSET_ENTRIES) {
    const excess = assetKeys.length - MAX_ASSET_ENTRIES;
    await Promise.all(assetKeys.slice(0, excess).map((k) => cache.delete(k)));
    assetCount = MAX_ASSET_ENTRIES;
  }
}

async function cacheAndPrune(req, res, isNav) {
  const cache = await caches.open(CACHE);
  const existed = await cache.match(req, { ignoreSearch: true });
  await cache.put(req, res);
  if (!existed) {
    // Count only the class being written; incrementing both inflated the
    // counters and disabled the prune fast-path for the worker's whole life.
    if (isNav) {
      if (navCount !== null) navCount++;
    } else if (assetCount !== null) {
      assetCount++;
    }
  }
  await seedCounts(cache);
  if (isNav) {
    await pruneNavIfNeeded(cache);
  } else {
    await pruneAssetsIfNeeded(cache);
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
