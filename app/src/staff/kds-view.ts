// Pure HTML template builders for KDS order cards and column lists.
import type { IconName } from '../kiosk/icons.ts';
import {
  elapsedColor,
  feesOf,
  feesTotalOf,
  formatElapsed,
  isClosedKdsStatus,
  isDelayed,
  mapsDirectionsUrl,
  numText,
  orderTimeOf,
  qtyOf,
  type KdsOrder,
} from './kds-data.ts';
import { INK, esc, icon } from './ui.ts';

export type KdsColumnStatus = 'Pending' | 'Preparing' | 'Ready' | 'Completed';

export interface KdsColumnDef {
  status: KdsColumnStatus;
  title: string;
  tab: string;
  icon: IconName;
  cls: string;
  tone: string;
  empty: string;
  emptyIcon: IconName;
}

export interface KdsCardRenderCtx {
  now: number;
  checked: ReadonlySet<string>;
  updating: ReadonlySet<string>;
  authHalted: boolean;
}

export function renderKdsCard(o: KdsOrder, ctx: KdsCardRenderCtx): string {
  const id = String(o.id ?? '');
  const num = String(o.orderNumber ?? id);
  const name = (o.customerName ?? 'Customer').trim();
  const phone = (o.customerPhone ?? '').trim();
  const addr = (o.customerAddress ?? '').trim();
  const type = o.type ?? 'Walk-In';
  const paid = (o.paymentStatus ?? 'NOT PAID').toUpperCase() === 'PAID';
  const method = o.paymentMethod ?? 'Cash';
  const status = o.status ?? 'Pending';
  const ts = orderTimeOf(o);
  const total = numText(o.total ?? 0);
  const lower = type.toLowerCase();
  const delivery = lower.includes('delivery');
  const pickup = lower.includes('pickup');
  const others = lower.includes('others');
  const delayed = isDelayed(o, ctx.now);
  const elapsed = formatElapsed(ts, ctx.now);
  const color = delayed ? INK : elapsedColor(ts, ctx.now);
  const busy = ctx.updating.has(id);
  const locked = busy || ctx.authHalted;
  const lat = typeof o.lat === 'number' ? o.lat : null;
  const lng = typeof o.lng === 'number' ? o.lng : null;

  const items = (o.items ?? [])
    .map((it, idx) => {
      const key = `${id}_${idx}`;
      const on = ctx.checked.has(key);
      return `<button type="button" class="kitem${on ? ' is-done' : ''}" data-check="${esc(key)}" aria-pressed="${on}">
        <span class="kitem__box">${on ? icon('check') : ''}</span>
        <span class="kitem__qty">${qtyOf(it)}x</span>
        <span class="kitem__text"><span class="kitem__name">${esc(it.name ?? 'Item')}</span>${it.variant ? `<span class="kitem__variant">${esc(it.variant)}</span>` : ''}</span>
      </button>`;
    })
    .join('');

  let action: string;
  const next =
    status === 'Pending'
      ? ['START PREPARING', 'Preparing', 'plate', 'outdoor_grill_outlined']
      : status === 'Preparing'
        ? ['MARK AS READY', 'Ready', 'green', 'done_all_rounded']
        : status === 'Ready'
          ? ['COMPLETE & DISPATCH', 'Completed', 'paper', 'task_alt_rounded']
          : null;
  if (next) {
    const [label, to, tone, ico] = next as [string, string, string, IconName];
    action = `<button type="button" class="kact kact--${tone}" data-status="${to}" data-id="${esc(id)}"${locked ? ' disabled' : ''}>${icon(busy ? 'hourglass_top_rounded' : ico)}<span>${busy ? 'UPDATING...' : esc(label)}</span></button>`;
  } else {
    action = `<p class="kact-done">ORDER ${esc(status)}</p>`;
  }

  const fees = feesOf(o);
  const feesSum = feesTotalOf(o);
  const closed = isClosedKdsStatus(status);
  const feeLines = fees.length
    ? `<ul class="kcard__fees" aria-label="Fees added to this order">${fees
        .map((f) => `<li class="kfee"><span class="kfee__name">${esc(f.label)}</span><span class="kfee__amt">+₱${f.amount}</span></li>`)
        .join('')}</ul>`
    : '';

  return `
<article class="kcard${delayed ? ' is-delayed' : ''}" data-card-id="${esc(id)}">
  <div class="kcard__top">
    <div class="kcard__ids">
      <span class="kcard__num">#${esc(num)}</span>
      <button type="button" class="kcard__ib" data-ticket="${esc(id)}" title="Kitchen Slip Ticket" aria-label="Kitchen slip ticket for #${esc(num)}">${icon('receipt_long_outlined')}</button>
      ${delivery ? `<button type="button" class="kcard__ib kcard__ib--copy" data-copy="${esc(id)}" title="Copy Delivery Dispatch Note" aria-label="Copy dispatch note for #${esc(num)}">${icon('copy_rounded')}</button>` : ''}
    </div>
    <span class="kcard__age${delayed ? ' is-delayed' : ''}" data-age style="color:${color}">${icon(delayed ? 'warning_amber_rounded' : 'access_time_rounded')}<span data-age-text>${esc(delayed ? `DELAYED (${elapsed})` : elapsed)}</span></span>
  </div>
  <div class="kcard__pills">
    <span class="kpill kpill--${delivery ? 'delivery' : pickup ? 'pickup' : others ? 'others' : 'walkin'}">${icon(delivery ? 'motorcycle_outlined' : pickup ? 'storefront_outlined' : others ? 'receipt_long_outlined' : 'shopping_bag_outlined')}<span>${esc(type.toUpperCase())}</span></span>
    <span class="kpill kpill--${paid ? 'paid' : 'collect'}">${esc(paid ? `PAID (${method})` : `COLLECT ₱${total}`)}</span>
  </div>
  <div class="kcard__who">
    <span class="kcard__name">${esc(name)}</span>
    ${phone ? `<a class="kcard__phone" href="tel:${esc(phone)}">${icon('phone_outlined')}<span>${esc(phone)}</span></a>` : ''}
  </div>
  ${
    delivery && addr
      ? `<div class="kcard__addr">${icon('place_outlined')}<span class="kcard__addrtext">${esc(addr)}</span>${
          lat !== null && lng !== null ? `<a class="kcard__map" href="${esc(mapsDirectionsUrl(lat, lng))}" target="_blank" rel="noopener">MAP</a>` : ''
        }</div>`
      : ''
  }
  <hr class="kcard__rule">
  <div class="kcard__items">${items}</div>
  ${feeLines}
  <div class="kcard__total">
    <span class="kcard__sum"><span class="kcard__tlabel">${delivery && !feesSum ? 'FOOD TOTAL: ' : 'TOTAL: '}</span><span class="kcard__tval">₱${esc(total)}</span></span>
    <div class="kcard__acts">
      ${closed ? '' : `<button type="button" class="kcard__alert" data-retry-alert="${esc(id)}"${locked ? ' disabled' : ''} title="Retry the Telegram order alert" aria-label="Retry Telegram alert for order #${esc(num)}">${icon('telegram_rounded')}<span>ALERT</span></button>`}
      ${closed ? '' : `<button type="button" class="kcard__fee${feesSum ? ' is-set' : ''}" data-fee="${esc(id)}"${locked ? ' disabled' : ''} title="Add or edit fees" aria-label="Add or edit fees for order #${esc(num)}">${icon('payments_rounded')}<span>${feesSum ? 'FEES' : 'FEE'}</span></button>`}
      ${closed ? '' : `<button type="button" class="kcard__cancel" data-cancel="${esc(id)}"${locked ? ' disabled' : ''}>Cancel</button>`}
    </div>
  </div>
  ${action}
</article>`;
}

export function renderKdsColumnList(col: KdsColumnDef, rows: KdsOrder[], ctx: KdsCardRenderCtx): string {
  if (!rows.length) return `<div class="kempty">${icon(col.emptyIcon)}<p>${col.empty}</p></div>`;
  return `<div class="klist">${rows.map((o) => renderKdsCard(o, ctx)).join('')}</div>`;
}
