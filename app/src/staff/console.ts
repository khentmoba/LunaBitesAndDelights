// The staff console bottom
// sheet the menu's "Staff console" item opens. Loaded only for staff.
import './console.css';
import { cart } from '../kiosk/cart.ts';
import type { IconName } from '../kiosk/icons.ts';
import { snack } from '../kiosk/snackbar.ts';
import { triggerTelegramSummary } from './nav.ts';
import { logout } from './session.ts';
import { ERROR, esc, go, icon, PLATE, showDialog, SUCCESS } from './ui.ts';
import { phtDateLabel } from '../kiosk/order.ts';

const ORANGE = '#FF9800';
const PURPLE = '#9C27B0';
const INFO = '#1F5FAD';
const MUTED = '#7D4D64';

const consoleBtn = (act: string, ico: IconName, title: string, color: string) =>
  `<button type="button" class="scon__big" data-act="${act}" style="--c:${color}">${icon(ico, 'scon__big-icon')}<span class="scon__big-title">${title}</span></button>`;

const actionItem = (act: string, ico: IconName, title: string, sub: string, color: string) =>
  `<button type="button" class="scon__item" data-act="${act}" style="--c:${color}"><span class="scon__circle">${icon(ico)}</span><span class="scon__text"><span class="scon__title">${esc(title)}</span><span class="scon__sub">${esc(sub)}</span></span>${icon('arrow_forward_ios_rounded', 'scon__arrow')}</button>`;

/** YYYY-MM-DD for `date`, in Asia/Manila (the sales-day timezone). Delegates
 *  to the kiosk order.ts helper (UTC+8 arithmetic) — never locale format(),
 *  whose ISO ordering is an engine quirk older Safari does not honor (F9). */
export function phtDateLabelOf(date: Date = new Date()): string {
  return phtDateLabel(date);
}

/** Opens the console. `onLogout` runs after the staff session ends. */
export function openStaffConsole(onLogout: () => void): void {
  let generating = false;
  /** Past-day resend (F9): '' = today. A missed day's report is otherwise
   *  only resendable via a manual callable invocation. */
  let reportDate = '';
  const markup = () => `<div class="scon__panel">
  <span class="scon__handle"></span>
  <h2 class="scon__head" id="scon-title" tabindex="-1" autofocus>STAFF CONTROL CONSOLE</h2>
  <div class="scon__row">${consoleBtn('kds', 'outdoor_grill_rounded', 'LIVE ORDERS', ORANGE)}${consoleBtn('dashboard', 'dashboard_rounded', 'DASHBOARD', PURPLE)}</div>
  ${actionItem('walkin', 'point_of_sale_rounded', 'WALK-IN ORDER', 'Take a walk-in order', SUCCESS)}
  ${actionItem('menu', 'menu_book_rounded', 'MENU MANAGER', 'Mark out of stock & edit prices', SUCCESS)}
  ${actionItem('analytics', 'bar_chart_rounded', 'SALES REPORTS', "Today's analytics & lifetime sales", INFO)}
  ${actionItem('notes', 'receipt_long_outlined', 'CUSTOMER NOTES', 'Read bug reports and menu wishes', PLATE)}
  ${actionItem('payments', 'payments_rounded', 'PAYMENT EXCEPTIONS', 'Review stuck payments', '#B3261E')}
  ${
    generating
      ? actionItem('report', 'hourglass_empty_rounded', 'GENERATING SUMMARY...', 'Sending report...', MUTED)
      : actionItem('report', 'telegram_rounded', 'TELEGRAM DAILY SUMMARY', reportDate ? `Send ${reportDate} sales metrics to Telegram` : "Send today's sales metrics to Telegram", INFO)
  }
  <div class="scon__resend">
    <label class="scon__resend-label" for="scon-report-date">Resend a missed day:</label>
    <input class="scon__resend-input" id="scon-report-date" type="date" value="${esc(reportDate)}" max="${phtDateLabelOf()}" aria-label="Report date to resend (blank means today)">
    <button type="button" class="scon__resend-clear" data-act="report-date-clear" ${reportDate ? '' : 'hidden'}>Today</button>
  </div>
  ${actionItem('logout', 'logout_rounded', 'LOGOUT STAFF PORTAL', 'Exit staff mode and clear active POS state', ERROR)}
</div>`;

  const d = showDialog(markup(), 'scon');
  d.setAttribute('aria-labelledby', 'scon-title');
  const render = () => { d.innerHTML = markup(); };

  async function sendReport() {
    generating = true;
    render();
    let authExpired = false;
    const sent = await triggerTelegramSummary(() => d.isConnected, {
      errorPrefix: 'CRASH',
      onAuthExpired: () => {
        authExpired = true;
        d.close();
        onLogout();
      },
      ...(reportDate ? { dateLabel: reportDate } : {}),
    });
    if (!d.isConnected || authExpired) return;
    if (sent) {
      d.close();
      return;
    }
    generating = false;
    render();
  }

  d.addEventListener('change', (ev) => {
    const input = ev.target as HTMLInputElement | null;
    if (input?.id !== 'scon-report-date') return;
    const value = input.value;
    const today = phtDateLabelOf();
    // Future/impossible dates clamp to today (server re-validates too).
    reportDate = /^\d{4}-\d{2}-\d{2}$/.test(value) && value <= today ? value : '';
    render();
  });

  d.addEventListener('click', (ev) => {
    const t = (ev.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    if (act === 'kds') go('/staff/kds');
    else if (act === 'dashboard') go('/staff/dashboard');
    else if (act === 'menu') go('/staff/menu');
    else if (act === 'analytics') go('/staff/analytics');
    else if (act === 'notes') go('/staff/notes');
    else if (act === 'payments') go('/staff/payments');
    else if (act === 'walkin') d.close();
    else if (act === 'report') {
      if (!generating) void sendReport();
    } else if (act === 'report-date-clear') {
      reportDate = '';
      render();
    } else if (act === 'logout') {
      d.close();
      void logout();
      cart.clear();
      onLogout();
      snack('STAFF LOGGED OUT', { color: PLATE });
    }
  });
}
