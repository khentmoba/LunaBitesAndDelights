// Small DOM helpers shared by the staff screens.
import { closeFeeSheet } from '../kiosk/fee-sheet.ts';
import { snack } from '../kiosk/snackbar.ts';
export { esc, icon } from '../kiosk/dom.ts';

/** The staff SnackBar: square, coloured, white 13px bold text, 3 s. */
export const staffSnack = (message: string, color: string, seconds = 3): void => snack(message, { color, seconds, square: true });

export const SUCCESS = '#1E7A3C';
export const ERROR = '#B3261E';
export const WARNING = '#B45309';
export const PLATE = '#D91566';
export const INK_SOFT = '#6B3A52';
export const INK = '#2A0F1E';

/** Dart's num.toString for a JSON number: whole numbers print without a fraction. */
export const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
export const int = (v: unknown): number => Math.trunc(num(v));

/** Navigate within the staff app (or out of it). */
let navigateHook: ((path: string, opts?: { replace?: boolean }) => boolean) | null = null;

/** The workspace router takes over staff paths; everything else is a real page load. */
export const setNavigateHook = (fn: ((path: string, opts?: { replace?: boolean }) => boolean) | null): void => {
  navigateHook = fn;
};

export const go = (path: string): void => {
  if (navigateHook?.(path)) return;
  location.assign(path);
};

/** Whether this page was opened from another page of the app, so the AppBar shows a back arrow. */
let navigatedInApp = false;

/** The workspace router moved to another screen without reloading, which the
 *  referrer of the first document cannot show. */
export const noteAppNavigation = (): void => {
  navigatedInApp = true;
};

export function cameFromApp(): boolean {
  if (navigatedInApp) return true;
  try {
    return document.referrer !== '' && new URL(document.referrer).origin === location.origin;
  } catch {
    return false;
  }
}

const openDialogs = new Set<HTMLDialogElement>();

/** Opens a modal dialog built from `html`; it removes itself once closed. */
export function showDialog(html: string, cls = 'sdialog'): HTMLDialogElement {
  const d = document.createElement('dialog');
  d.className = cls;
  d.innerHTML = html;
  openDialogs.add(d);
  d.addEventListener('close', () => {
    openDialogs.delete(d);
    d.remove();
  });
  d.addEventListener('click', (e) => {
    if (e.target === d) d.close();
  });
  document.body.append(d);
  try {
    d.showModal();
  } catch {
    // Another modal is already open (fee sheet, item sheet, a nested
    // showDialog): showModal() throws InvalidStateError. Don't leave an
    // untracked, never-open dialog in the DOM — remove it and return the
    // closed element so callers' close handlers stay safe no-ops. Mirrors
    // fee-sheet.ts's guard.
    openDialogs.delete(d);
    d.remove();
  }
  return d;
}

/** Closes and removes any open staff modal dialogs (e.g. on logout or screen teardown). */
export function closeAllDialogs(): void {
  // The fee sheet is its own <dialog> (also used by the POS checkout), so it
  // is tracked separately; without this it floats over the next screen after
  // KDS navigation and its save silently resolves into a disposed screen.
  closeFeeSheet();
  for (const d of [...openDialogs]) {
    openDialogs.delete(d);
    if (d.open) d.close();
    d.remove();
  }
}

/** Runs each gradient exactly corner to corner (top-left to bottom-right) by setting the angle from the box's size. */
export function diagonals(scope: ParentNode): void {
  for (const el of scope.querySelectorAll<HTMLElement>('[data-ga]')) {
    const { width, height } = el.getBoundingClientRect();
    if (width && height) el.style.setProperty('--ga', `${180 - (Math.atan2(width, height) * 180) / Math.PI}deg`);
  }
}
