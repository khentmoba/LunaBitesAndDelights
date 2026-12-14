// Staff app service worker: makes the app installable and keeps the last
// good copy of each staff page for when the kitchen tablet drops off Wi-Fi.
// HTML navigations always come from the network first so deploys show up on
// the next load; immutable hashed bundles and fonts are served cache-first.
//
// CACHE DISCIPLINE (A9): bump CACHE in the same PR that changes anything
// under /kiosk/fonts/, /kiosk/images/, or /img/. Those paths are unhashed
// (fonts are stale-while-revalidate), so a changed font or menu image
// without a bump serves the old bytes on returning devices until background
// revalidation lands. Reviewers: flag a fonts/images/img change with no
// CACHE bump.
const CACHE = 'luna-staff-v9';
const MAX_ASTRO_ENTRIES = 40;
const MAX_NAVIGATION_ENTRIES = 8;
const MAX_ASSET_ENTRIES = 40;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('luna-staff-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function isNavigationCacheUrl(url) {
  const { pathname } = new URL(url);
  if (pathname === '/staff/sw.js' || pathname === '/staff/manifest.webmanifest') return false;
  return pathname === '/staff' || pathname.startsWith('/staff/');
}

// M5: approximate per-class entry counts in worker memory so the common path
// (put well under the cap) skips the O(n) cache.keys() enumeration per write.
// Counts seed lazily from one enumeration on first use; hard caps backstop.
let astroCount = null;
let navCount = null;
let assetCount = null;

async function seedCounts(cache) {
  if (astroCount !== null && navCount !== null && assetCount !== null) return;
  const keys = await cache.keys();
  let astro = 0;
  let nav = 0;
  let assets = 0;
  for (const k of keys) {
    const pathname = new URL(k.url).pathname;
    if (pathname.startsWith('/_astro/')) astro++;
    else if (isNavigationCacheUrl(k.url)) nav++;
    else if (isFontAssetPath(pathname)) assets++;
  }
  if (astroCount === null) astroCount = astro;
  if (navCount === null) navCount = nav;
  if (assetCount === null) assetCount = assets;
}

async function cacheAndPrune(req, res) {
  const cache = await caches.open(CACHE);
  const existed = await cache.match(req, { ignoreSearch: true });
  await cache.put(req, res);
  const pathname = new URL(req.url).pathname;
  if (!existed) {
    // Count only the class being written; incrementing all three inflated the
    // counters and disabled the prune fast-paths for the worker's whole life.
    if (pathname.startsWith('/_astro/')) {
      if (astroCount !== null) astroCount++;
    } else if (req.mode === 'navigate') {
      if (navCount !== null) navCount++;
    } else if (isFontAssetPath(pathname)) {
      if (assetCount !== null) assetCount++;
    }
  }
  await seedCounts(cache);
  if (pathname.startsWith('/_astro/')) {
    if (astroCount !== null && astroCount <= MAX_ASTRO_ENTRIES) return;
    const keys = await cache.keys();
    const astroKeys = keys.filter((k) => new URL(k.url).pathname.startsWith('/_astro/'));
    astroCount = astroKeys.length;
    if (astroKeys.length > MAX_ASTRO_ENTRIES) {
      await Promise.all(astroKeys.slice(0, astroKeys.length - MAX_ASTRO_ENTRIES).map((k) => cache.delete(k)));
      astroCount = MAX_ASTRO_ENTRIES;
    }
  } else if (req.mode === 'navigate') {
    if (navCount !== null && navCount <= MAX_NAVIGATION_ENTRIES) return;
    const keys = await cache.keys();
    // Cache.keys() returns cloned Requests whose mode is never 'navigate'.
    const navigationKeys = keys.filter((key) => isNavigationCacheUrl(key.url));
    navCount = navigationKeys.length;
    if (navigationKeys.length > MAX_NAVIGATION_ENTRIES) {
      await Promise.all(navigationKeys.slice(0, navigationKeys.length - MAX_NAVIGATION_ENTRIES).map((key) => cache.delete(key)));
      navCount = MAX_NAVIGATION_ENTRIES;
    }
  } else if (isFontAssetPath(pathname)) {
    // Unhashed fonts/logos are written through this same helper; without a
    // prune they accumulate to the browser quota and can evict the whole
    // offline shell on a long-lived kitchen tablet (mirrors kiosk-sw.js).
    if (assetCount !== null && assetCount <= MAX_ASSET_ENTRIES) return;
    const keys = await cache.keys();
    const assetKeys = keys.filter((k) => isFontAssetPath(new URL(k.url).pathname));
    assetCount = assetKeys.length;
    if (assetKeys.length > MAX_ASSET_ENTRIES) {
      await Promise.all(assetKeys.slice(0, assetKeys.length - MAX_ASSET_ENTRIES).map((k) => cache.delete(k)));
      assetCount = MAX_ASSET_ENTRIES;
    }
  }
}

function isFontAssetPath(pathname) {
  return pathname.startsWith('/kiosk/fonts/') || pathname.startsWith('/kiosk/images/luna_logo') || pathname.startsWith('/img/luna-logo-');
}

function matchCache(req, opts) {
  return caches.open(CACHE).then((c) => c.match(req, opts));
}

function isCacheableResponse(res) {
  return res.type === 'basic' && res.status === 200 && !res.redirected;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  const immutable = url.pathname.startsWith('/_astro/');
  if (immutable) {
    event.respondWith(
      matchCache(req).then((hit) => {
        if (hit) return hit;
        return fetch(req).then((res) => {
          if (isCacheableResponse(res)) {
            const copy = res.clone();
            event.waitUntil(cacheAndPrune(req, copy).catch(() => {}));
          }
          return res;
        });
      }),
    );
    return;
  }
  // Fonts and logos are unhashed: serve cache-first and revalidate in the
  // background (like the kiosk worker) instead of blocking first paint on a
  // network-first logo fetch on every staff page load.
  const fontAsset = isFontAssetPath(url.pathname);
  if (fontAsset) {
    event.respondWith(
      matchCache(req).then((hit) => {
        const net = fetch(req).then((res) => {
          if (isCacheableResponse(res)) {
            const copy = res.clone();
            event.waitUntil(cacheAndPrune(req, copy).catch(() => {}));
          }
          return res;
        });
        if (hit) {
          event.waitUntil(net.catch(() => {}));
          return hit;
        }
        return net;
      }),
    );
    return;
  }
  const shell = req.mode === 'navigate';
  if (!shell) return;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (isCacheableResponse(res)) {
          const copy = res.clone();
          event.waitUntil(cacheAndPrune(req, copy).catch(() => {}));
        }
        return res;
      })
      .catch(() =>
        matchCache(req)
          .then((hit) => hit ?? (req.mode === 'navigate' ? matchCache(req, { ignoreSearch: true }) : undefined))
          // Offline deep-link (e.g. /staff/kds/) whose page was evicted from
          // the nav cache: fall back to the cached /staff/ shell, which
          // boots the same gate+router, instead of a browser error page
          // (audit F11, mirrors kiosk-sw.js OFFLINE_FALLBACKS).
          .then((hit) => hit ?? matchCache('/staff/'))
          .then((hit) => hit ?? matchCache('/staff/index.html'))
          .then((hit) => hit ?? Response.error()),
      ),
  );
});
