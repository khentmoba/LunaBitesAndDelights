// Every staff screen sits behind the sign-in gate until the session is staff.
import { hasStoredStaffUser } from '../kiosk/staff-hint.ts';
import { mountLogin } from './login.ts';
import { currentStaff, watchStaff, type Staff } from './session.ts';
import { closeAllDialogs } from './ui.ts';

type Mount = (root: HTMLElement, staff: () => Staff | null) => (() => void) | void;
type MountLoader = Mount | (() => Promise<Mount>);

let swRegistered = false;

/** Registers the staff PWA service worker immediately if load already fired, else on load. */
export function registerStaffServiceWorker(
  win: Pick<Window, 'addEventListener'> = window,
  doc: Pick<Document, 'readyState'> = document,
  nav: { serviceWorker?: { register: (url: string, opts?: { scope?: string }) => Promise<unknown> } } | undefined =
    typeof navigator !== 'undefined' ? navigator : undefined,
): boolean {
  const sw = nav?.serviceWorker;
  if (!sw) return false;
  const register = () => {
    try {
      void sw.register('/staff/sw.js', { scope: '/staff/' }).catch(() => {});
    } catch {
      // Ignore synchronous registration errors so the staff UI still mounts.
    }
  };
  if (doc.readyState === 'complete') register();
  else win.addEventListener('load', register, { once: true });
  return true;
}

export function gate(root: HTMLElement, mount: MountLoader): void {
  if (!swRegistered) {
    swRegistered = registerStaffServiceWorker();
  }
  let shown: 'login' | 'screen' | null = null;
  let dispose: (() => void) | void;
  let mountSeq = 0;
  let resolvedMount: Mount | null = null;
  let loaderPromise: Promise<Mount> | null = null;

  const loadMount = (): Promise<Mount> => {
    if (resolvedMount) return Promise.resolve(resolvedMount);
    if (mount.length >= 1) {
      resolvedMount = mount as Mount;
      return Promise.resolve(resolvedMount);
    }
    loaderPromise ??= (mount as () => Promise<Mount>)().then(
      (fn) => {
        resolvedMount = fn;
        return fn;
      },
      (err) => {
        loaderPromise = null;
        throw err;
      },
    );
    return loaderPromise;
  };

  const show = (want: 'login' | 'screen') => {
    if (want === shown) return;
    const seq = ++mountSeq;
    closeAllDialogs();
    dispose?.();
    dispose = undefined;
    shown = want;
    document.body.classList.toggle('is-gated', want === 'login');
    if (want === 'screen') {
      void loadMount().then(
        (fn) => {
          if (seq !== mountSeq || shown !== 'screen') return;
          dispose = fn(root, currentStaff);
        },
        () => {
          if (seq !== mountSeq || shown !== 'screen') return;
          show('login');
        },
      );
    } else dispose = mountLogin(root);
  };

  void hasStoredStaffUser()
    .then((hasStaff) => {
      if (hasStaff) {
        void loadMount().catch(() => {});
      } else if (shown === null) {
        show('login');
      }
    })
    .catch(() => {});

  watchStaff((staff) => {
    show(staff ? 'screen' : 'login');
  });
}
