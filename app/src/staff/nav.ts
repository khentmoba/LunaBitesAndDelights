import { cart } from '../kiosk/cart.ts';
import { glyph, type IconName } from '../kiosk/icons.ts';
import { snack } from '../kiosk/snackbar.ts';
import { staffCall } from './call.ts';
import { logout, type Staff } from './session.ts';
import { ERROR, esc, go, icon, SUCCESS, WARNING } from './ui.ts';

export type StaffSection = 'kds' | 'dashboard' | 'menu' | 'reports' | 'notes' | 'payments';

export interface StaffNavItem {
  id: StaffSection;
  href: string;
  label: string;
  shortLabel: string;
  icon: IconName;
}

export const STAFF_NAV_ITEMS: readonly StaffNavItem[] = [
  { id: 'kds', href: '/staff/kds/', label: 'Live Orders', shortLabel: 'Orders', icon: 'outdoor_grill_rounded' },
  { id: 'dashboard', href: '/staff/dashboard/', label: 'Overview', shortLabel: 'Home', icon: 'dashboard_rounded' },
  { id: 'menu', href: '/staff/menu/', label: 'Menu', shortLabel: 'Menu', icon: 'menu_book_rounded' },
  { id: 'reports', href: '/staff/analytics/', label: 'Reports', shortLabel: 'Reports', icon: 'bar_chart_rounded' },
  { id: 'notes', href: '/staff/notes/', label: 'Notes', shortLabel: 'Notes', icon: 'receipt_long_outlined' },
  { id: 'payments', href: '/staff/payments/', label: 'Payments', shortLabel: 'Pay', icon: 'payments_rounded' },
];

export function staffNav(active: StaffSection, staff?: Staff | null): string {
  const roleLabel = staff?.isAdmin ? 'ADMIN' : 'STAFF';
  const links = STAFF_NAV_ITEMS.map((item) => {
    const isCurrent = item.id === active;
    return `<a class="snav__link${isCurrent ? ' is-active' : ''}" href="${item.href}"${isCurrent ? ' aria-current="page"' : ''}>${icon(item.icon, 'snav__icon')}<span class="snav__label">${esc(item.label)}</span><span class="snav__short">${esc(item.shortLabel)}</span></a>`;
  }).join('');

  return `<nav class="snav" aria-label="Staff navigation">
  <div class="snav__inner">
    <a class="snav__brand" href="/staff/dashboard/" aria-label="Luna Staff Overview">
      <span class="snav__logo"><picture><source srcset="/img/luna-logo-240.avif" type="image/avif"><img src="/kiosk/images/luna_logo.webp" alt="" width="24" height="28" decoding="async"></picture></span>
      <span class="snav__brand-text">
        <span class="snav__brand-name">LUNA STAFF</span>
        <span class="snav__role${staff?.isAdmin ? ' snav__role--admin' : ''}">${roleLabel}</span>
      </span>
    </a>
    <div class="snav__links">${links}</div>
    <div class="snav__utils">
      <a class="snav__pos" href="/kiosk/menu/" title="Take a walk-in order">${icon('point_of_sale_outlined')}<span>POS Walk-In</span></a>
      <button type="button" class="snav__util" data-snav="report" title="Send Telegram Daily Summary" aria-label="Send Telegram Daily Summary">${icon('telegram_rounded')}</button>
      <button type="button" class="snav__util snav__util--exit" data-snav="logout" title="Logout Staff Portal" aria-label="Logout Staff Portal">${icon('logout_rounded')}</button>
    </div>
    <span class="snav__live" role="status" aria-live="polite" data-snav-live></span>
  </div>
</nav>`;
}

let telegramSummaryInFlight = false;
/** Every mounted nav that paints the shared send state. */
const busyScopes = new Set<ParentNode>();

export const isTelegramSummaryInFlight = (): boolean => telegramSummaryInFlight;

/** Paints the send state on every mounted nav, not just the one that started it. */
function paintTelegramBusy(busy: boolean): void {
  for (const scope of busyScopes) syncTelegramBusy(scope, busy);
}

/** Patches the role chip when the token's role lands after the first paint. */
export function syncStaffRole(scope: ParentNode, staff: Staff | null): void {
  const chip = scope.querySelector<HTMLElement>('.snav__role');
  if (!chip) return;
  chip.textContent = staff?.isAdmin ? 'ADMIN' : 'STAFF';
  chip.classList.toggle('snav__role--admin', Boolean(staff?.isAdmin));
}

export function syncTelegramBusy(scope: ParentNode, busy: boolean): void {
  for (const btn of scope.querySelectorAll<HTMLElement>('button[data-snav="report"], button[data-act="telegram"]')) {
    if (busy) {
      btn.setAttribute('aria-busy', 'true');
      btn.setAttribute('aria-disabled', 'true');
      if (btn.dataset.snav === 'report') btn.classList.add('is-busy');
      const titleEl = btn.querySelector<HTMLElement>('.daction__title');
      if (titleEl) titleEl.textContent = 'Sending...';
      // The dashboard action swaps its glyph while sending; restore it too,
      // or the hourglass sticks until the next full dashboard render.
      const glyphEl = btn.querySelector<HTMLElement>('.tint-box .icon');
      if (glyphEl) glyphEl.innerHTML = glyph('hourglass_empty_rounded');
    } else {
      btn.removeAttribute('aria-busy');
      btn.removeAttribute('aria-disabled');
      btn.classList.remove('is-busy');
      const titleEl = btn.querySelector<HTMLElement>('.daction__title');
      if (titleEl) titleEl.textContent = 'Daily Summary';
      const glyphEl = btn.querySelector<HTMLElement>('.tint-box .icon');
      if (glyphEl) glyphEl.innerHTML = glyph('telegram_rounded');
    }
  }
  const live = scope.querySelector<HTMLElement>('[data-snav-live]');
  if (live) live.textContent = busy ? 'Sending daily summary to Telegram...' : '';
}

export async function triggerTelegramSummary(
  isAlive: () => boolean,
  opts?: { onAuthExpired?: () => void; errorPrefix?: string; dateLabel?: string },
): Promise<boolean> {
  if (telegramSummaryInFlight) return false;
  telegramSummaryInFlight = true;
  paintTelegramBusy(true);
  try {
    // 150s vs the server's 120s timeout: the client must outlive the server
    // by an RTT/cold-start margin, or it aborts a send that is still
    // completing and strands the retry on the per-5-minute rate limit.
    // `dateLabel` (YYYY-MM-DD) resends a missed past day (F9); the server
    // re-validates the shape and defaults to today otherwise.
    const data = opts?.dateLabel ? { dateLabel: opts.dateLabel } : {};
    const res = await staffCall<{ success?: boolean; message?: string }>('triggerManualReport', data, { timeoutSecs: 150 });
    if (!isAlive()) return false;
    if (!res.ok) {
      if (res.kind === 'auth') {
        opts?.onAuthExpired?.();
        snack(res.message, { color: ERROR });
        return false;
      }
      snack(`${opts?.errorPrefix ?? 'ERROR'}: ${res.message}`, { color: ERROR });
      return false;
    }
    if (res.data.success === true) {
      snack('SALES REPORT SENT TO TELEGRAM!', { color: SUCCESS });
      return true;
    }
    snack(`ERROR: ${res.data.message ?? 'No message'}`, { color: WARNING });
    return false;
  } finally {
    telegramSummaryInFlight = false;
    // The screen that started the send may be gone; whatever is mounted now
    // still has to stop showing "Sending...".
    paintTelegramBusy(false);
  }
}

export function bindStaffNav(root: ParentNode, getStaff: () => Staff | null): () => void {
  let disposed = false;
  busyScopes.add(root);
  syncTelegramBusy(root, telegramSummaryInFlight);

  const onClick = (ev: Event) => {
    const target = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-snav]');
    if (!target || target.disabled || target.getAttribute('aria-disabled') === 'true') return;
    const action = target.dataset.snav;
    if (action === 'logout') {
      cart.clear();
      void logout().then(() => go('/'));
    } else if (action === 'report') {
      if (telegramSummaryInFlight || !getStaff()) return;
      void triggerTelegramSummary(() => !disposed);
    }
  };

  root.addEventListener('click', onClick);
  return () => {
    disposed = true;
    busyScopes.delete(root);
    root.removeEventListener('click', onClick);
  };
}
