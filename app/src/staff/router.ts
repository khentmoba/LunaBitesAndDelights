// The staff workspace is one document. The gate signs in once and this router
// swaps screens inside #app, so a nav click never reloads the page: no white
// frame, no re-download of the Firebase SDK, no second auth round trip.
import type { StaffSection } from './nav.ts';
import type { Staff } from './session.ts';
import { closeAllDialogs, esc, noteAppNavigation, setNavigateHook } from './ui.ts';

export type StaffMount = (root: HTMLElement, staff: () => Staff | null) => (() => void) | void;

export interface StaffScreen {
  readonly path: string;
  readonly section: StaffSection;
  readonly label: string;
  readonly title: string;
  /** The Scaffold colour behind the screen, applied to <body> as the screen mounts. */
  readonly ground: 'ground' | 'blush';
  /** Extra paths that resolve here; /staff/ boots the live board. */
  readonly aliases?: readonly string[];
  load(): Promise<StaffMount>;
}

export const STAFF_SCREENS: readonly StaffScreen[] = [
  {
    path: '/staff/kds',
    section: 'kds',
    label: 'Live Orders',
    title: 'Luna Live Operations',
    ground: 'ground',
    aliases: ['/staff'],
    load: () => import('./kds.ts').then((m) => m.mountKds),
  },
  {
    path: '/staff/dashboard',
    section: 'dashboard',
    label: 'Overview',
    title: 'Luna Admin Dashboard',
    ground: 'blush',
    load: () => import('./dashboard.ts').then((m) => m.mountDashboard),
  },
  {
    path: '/staff/menu',
    section: 'menu',
    label: 'Menu',
    title: 'Menu Manager · Luna Bites & Delights',
    ground: 'blush',
    load: () => import('./menu-manager.ts').then((m) => m.mountMenuManager),
  },
  {
    path: '/staff/analytics',
    section: 'reports',
    label: 'Reports',
    title: 'Luna Sales Dashboard',
    ground: 'blush',
    load: () => import('./reports.ts').then((m) => m.mountAnalytics),
  },
  {
    path: '/staff/lifetime',
    section: 'reports',
    label: 'Lifetime Sales',
    title: 'Luna Lifetime Sales Report',
    ground: 'blush',
    load: () => import('./reports.ts').then((m) => m.mountLifetime),
  },
  {
    path: '/staff/notes',
    section: 'notes',
    label: 'Notes',
    title: 'Customer Notes · Luna Bites & Delights',
    ground: 'blush',
    load: () => import('./notes.ts').then((m) => m.mountNotes),
  },
  {
    path: '/staff/payments',
    section: 'payments',
    label: 'Payments',
    title: 'Payment Exceptions · Luna Bites & Delights',
    ground: 'blush',
    load: () => import('./payments.ts').then((m) => m.mountPayments),
  },
];

/** Trailing slashes are the same screen: /staff/ and /staff are the board. */
const normalize = (path: string): string => (path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path);

/** The screen a staff path resolves to, or null when it is not a staff screen. */
export function staffScreenFor(path: string): StaffScreen | null {
  const p = normalize(path);
  return STAFF_SCREENS.find((s) => s.path === p || s.aliases?.includes(p)) ?? null;
}

let host: HTMLElement | null = null;
let staffOf: () => Staff | null = () => null;
let screen: StaffScreen | null = null;
let dispose: (() => void) | null = null;
let seq = 0;
let running = false;
/** The ground the first document shipped, restored when the workspace unmounts. */
let documentBlush: boolean | null = null;
const scrollMemo = new Map<string, number>();

/** Pathname-only key for scroll save/restore: a query-string URL must find the same entry the pathname saved. */
export function scrollKeyFor(path: string): string {
  return path.split('?')[0] ?? path;
}
const loads = new WeakMap<StaffScreen, Promise<StaffMount>>();

/** Imports a screen once; later navigations reuse the resolved module. */
function loadScreen(s: StaffScreen): Promise<StaffMount> {
  let pending = loads.get(s);
  if (!pending) {
    pending = s.load();
    loads.set(s, pending);
    pending.catch(() => loads.delete(s));
  }
  return pending;
}

/**
 * One-shot guard for the chunk-failure full reload below: after one reload
 * for a given path, a repeat failure renders the mount error instead of
 * reloading forever (offline tablet holding stale HTML for an evicted chunk).
 */
const CHUNK_RELOAD_PREFIX = 'staff-chunk-reload:';

/**
 * In-memory fallback for the one-shot markers, plus a persistence probe:
 * where sessionStorage throws (private mode, blocked storage) a marker
 * written by this document dies with it, so a fresh document would mark and
 * assign again — an infinite reload loop on the kitchen tablet. The Set
 * still dedupes repeated failures inside one document, but the automatic
 * reload is only taken when the marker actually persists; otherwise the
 * catch renders the mount error directly (RETRY stays user-initiated).
 */
const chunkReloadAttempts = new Set<string>();
let chunkReloadPersistence: 'unknown' | 'persisted' | 'blocked' = 'unknown';

function chunkReloadAttempted(pathname: string): boolean {
  const key = normalize(pathname);
  if (chunkReloadAttempts.has(key)) return true;
  try {
    const hit = sessionStorage.getItem(CHUNK_RELOAD_PREFIX + key) === '1';
    if (chunkReloadPersistence === 'unknown') chunkReloadPersistence = 'persisted';
    return hit;
  } catch {
    chunkReloadPersistence = 'blocked';
    return false;
  }
}

/**
 * Records the one-shot marker. Returns whether it will survive the reload
 * the caller is about to trigger (storage reachable), so the caller can
 * fall back to the mount error when it cannot.
 */
function markChunkReloadAttempted(pathname: string): boolean {
  chunkReloadAttempts.add(normalize(pathname));
  if (chunkReloadPersistence === 'blocked') return false;
  try {
    sessionStorage.setItem(CHUNK_RELOAD_PREFIX + normalize(pathname), '1');
    chunkReloadPersistence = 'persisted';
    return true;
  } catch {
    chunkReloadPersistence = 'blocked';
    return false;
  }
}

function clearChunkReloadAttempt(pathname: string): void {
  chunkReloadAttempts.delete(normalize(pathname));
  try {
    sessionStorage.removeItem(CHUNK_RELOAD_PREFIX + normalize(pathname));
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

/** Drops every one-shot marker so a fresh staff session starts clean. */
function clearAllChunkReloadAttempts(): void {
  chunkReloadAttempts.clear();
  chunkReloadPersistence = 'unknown';
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i -= 1) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(CHUNK_RELOAD_PREFIX)) sessionStorage.removeItem(key);
    }
  } catch {
    // Storage unavailable: markers cannot exist either.
  }
}

/** A slim progress line under the nav while the next screen's chunk loads. */
function setBusy(on: boolean): void {
  if (on) document.documentElement.setAttribute('data-staff-busy', '');
  else document.documentElement.removeAttribute('data-staff-busy');
}

function announce(text: string): void {
  let live = document.querySelector<HTMLElement>('[data-staff-announcer]');
  if (!live) {
    live = document.createElement('p');
    live.className = 'staff-announcer';
    live.setAttribute('data-staff-announcer', '');
    live.setAttribute('role', 'status');
    live.setAttribute('aria-live', 'polite');
    document.body.append(live);
  }
  live.textContent = text;
}

/** Moves focus to the new screen's heading so a keyboard user is not left in the old one. */
function focusScreen(el: HTMLElement): void {
  const target = el.querySelector<HTMLElement>('h1') ?? el;
  if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
  // A heading is not interactive, so it takes no focus ring; the route
  // announcer is what tells a screen reader the screen changed.
  target.setAttribute('data-staff-focus', '');
  try {
    target.focus({ preventScroll: true });
  } catch {
    // Focus is a nicety; never let it break the swap.
  }
}

/** Error state for a screen whose mount threw, with a retry that remounts it. */
function renderMountError(s: StaffScreen, path: string): void {
  if (!host) return;
  host.innerHTML = `<section class="staff-screen-error">
    <h1>${esc(s.label)}</h1>
    <div class="derr" role="alert">
      <span class="derr__text">This screen failed to load. Tap RETRY to try again.</span>
      <button type="button" class="dtext" data-staff-retry>RETRY</button>
    </div>
  </section>`;
  host.querySelector<HTMLElement>('[data-staff-retry]')?.addEventListener('click', () => {
    const targetPath = path.split('?')[0] ?? path;
    if (chunkReloadAttempted(targetPath)) {
      // Re-importing in this document re-fetches the same stale hashed chunk
      // and can only fail again; recovery is a real document load (HTML
      // navigations are network-first, so fresh chunks come with it). Clear
      // the marker first so the loaded document gets its one automatic
      // reload back if the chunk is still missing. With blocked storage the
      // cleared marker cannot be re-marked either, so this tap is already
      // the user's one deliberate reload: assign directly.
      clearChunkReloadAttempt(targetPath);
      location.assign(path);
      return;
    }
    void show(s, path, { replace: true });
  });
}

/**
 * Mounts `s` into the host. The previous screen stays on screen until the new
 * module resolves, so a first visit shows the old page rather than a blank one.
 */
async function show(s: StaffScreen, path: string, opts: { replace?: boolean; scrollTo?: number } = {}): Promise<void> {
  if (!host) return;
  // Every navigation invalidates an older one, including the fast path below:
  // Back to the screen that is still mounted must not be overwritten by a
  // screen whose chunk was already on its way.
  const token = ++seq;
  const same = screen === s;
  const url = normalize(path);
  if (location.pathname !== path) {
    if (!same) scrollMemo.set(location.pathname, window.scrollY);
    if (opts.replace) history.replaceState({ staff: url }, '', path);
    else history.pushState({ staff: url }, '', path);
  }
  if (same) {
    setBusy(false);
    if (opts.scrollTo !== undefined) window.scrollTo(0, opts.scrollTo);
    return;
  }

  setBusy(true);
  let mount: StaffMount;
  try {
    mount = await loadScreen(s);
  } catch {
    // A stale deploy or an offline tablet: take the real page load instead —
    // but only when this navigation is still the live one. A stale failure
    // must not yank the user away from a screen they already moved on to.
    // The reload is one-shot per path: if the reloaded page hits the same
    // missing chunk (initial mount, or the RETRY button), show the mount
    // error rather than looping assign() forever. When the marker cannot
    // persist across the reload (blocked storage), skip the automatic
    // reload entirely — the fresh document would see an unmarked path and
    // loop — and render the mount error directly.
    if (token === seq && host && running) {
      setBusy(false);
      const targetPath = path.split('?')[0] ?? path;
      if (chunkReloadAttempted(targetPath) || !markChunkReloadAttempted(targetPath)) {
        renderMountError(s, path);
      } else {
        location.assign(path);
      }
    }
    return;
  }
  if (token !== seq || !host || !running) return;
  setBusy(false);
  closeAllDialogs();
  try {
    dispose?.();
  } catch (e) {
    console.warn('Staff screen teardown failed', e);
  }
  dispose = null;
  document.title = s.title;
  document.body.classList.toggle('staff--blush', s.ground === 'blush');
  let mounted = true;
  try {
    dispose = mount(host, staffOf) ?? null;
    // Only a successful mount counts as the current screen; otherwise the
    // `same` fast path above would strand the broken render forever.
    screen = s;
    // Clear the one-shot reload marker only now that the screen actually
    // mounted. Clearing it right after the chunk loaded stranded a throwing
    // mount on the cached module: RETRY saw no marker, re-show() returned
    // the cached mount, and the same error threw forever — the full-reload
    // recovery stayed unreachable for mount failures.
    clearChunkReloadAttempt(path.split('?')[0] ?? path);
  } catch (e) {
    mounted = false;
    screen = null;
    dispose = null;
    console.error('Staff screen failed to mount', e);
    // Drop the cached module so RETRY re-imports a (possibly redeployed)
    // chunk instead of re-throwing from the same in-memory copy.
    loads.delete(s);
    renderMountError(s, path);
  }
  // scrollMemo is keyed by pathname (see the save above); a path carrying a
  // query string must look up the same key or the restore position is lost.
  window.scrollTo(0, opts.scrollTo ?? scrollMemo.get(scrollKeyFor(path)) ?? 0);
  noteAppNavigation();
  announce(mounted ? s.label : `${s.label} failed to load`);
  focusScreen(host);
}

/** Router-internal navigation for a staff path; false when it is not one. */
export function staffNavigate(path: string, opts: { replace?: boolean } = {}): boolean {
  if (!running) return false;
  let url: URL;
  try {
    url = new URL(path, location.href);
  } catch {
    return false;
  }
  if (url.origin !== location.origin) return false;
  const s = staffScreenFor(url.pathname);
  if (!s) return false;
  void show(s, url.pathname + url.search, opts);
  return true;
}

const onDocumentClick = (ev: MouseEvent): void => {
  if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
  const link = (ev.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
  let url: URL;
  try {
    url = new URL(link.href, location.href);
  } catch {
    return;
  }
  if (url.origin !== location.origin) return;
  const s = staffScreenFor(url.pathname);
  if (!s) return;
  ev.preventDefault();
  void show(s, url.pathname + url.search);
};

const prefetched = new Set<StaffScreen>();
const onIntent = (ev: Event): void => {
  const link = (ev.target as Element | null)?.closest?.('a[href]');
  if (!link) return;
  let url: URL;
  try {
    url = new URL((link as HTMLAnchorElement).href, location.href);
  } catch {
    return;
  }
  if (url.origin !== location.origin) return;
  const s = staffScreenFor(url.pathname);
  if (!s || s === screen || prefetched.has(s)) return;
  prefetched.add(s);
  void loadScreen(s).catch(() => prefetched.delete(s));
};

// Screens are warmed on navigation intent only (pointerover/touchstart/
// focusin above), never by an idle blanket prefetch: a kitchen tablet on
// metered mobile data should not download every screen's chunk — and compete
// with the KDS live listener's first sync — just for opening the board.

const onPopState = (): void => {
  const s = staffScreenFor(location.pathname);
  if (!s) {
    location.reload();
    return;
  }
  void show(s, location.pathname + location.search, { replace: true, scrollTo: scrollMemo.get(location.pathname) ?? 0 });
};

/** Mounts the screen for the current URL and starts handling staff navigation. */
export function startRouter(hostEl: HTMLElement, getStaff: () => Staff | null): void {
  if (running) {
    stopRouter();
  }
  host = hostEl;
  staffOf = getStaff;
  running = true;
  documentBlush ??= document.body.classList.contains('staff--blush');
  setNavigateHook((path, opts) => staffNavigate(path, opts));
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('pointerover', onIntent, { passive: true });
  document.addEventListener('touchstart', onIntent, { passive: true });
  document.addEventListener('focusin', onIntent);
  window.addEventListener('popstate', onPopState);

  const initial = staffScreenFor(location.pathname) ?? STAFF_SCREENS[0]!;
  void show(initial, location.pathname);
}

/** Tears the current screen down; the caller shows the sign-in gate next. */
export function stopRouter(): void {
  running = false;
  seq += 1;
  clearAllChunkReloadAttempts();
  setBusy(false);
  setNavigateHook(null);
  document.removeEventListener('click', onDocumentClick);
  document.removeEventListener('pointerover', onIntent);
  document.removeEventListener('touchstart', onIntent);
  document.removeEventListener('focusin', onIntent);
  window.removeEventListener('popstate', onPopState);
  closeAllDialogs();
  try {
    dispose?.();
  } catch (e) {
    console.warn('Staff screen teardown failed', e);
  }
  dispose = null;
  screen = null;
  host = null;
  if (documentBlush !== null) document.body.classList.toggle('staff--blush', documentBlush);
}
