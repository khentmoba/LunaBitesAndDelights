import { getFirestore } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { itemKey, isCountableOrder, finiteNumber } from '../util';
import { escapeMd } from '../telegram_api';
import { dayFromDoc, isDailyStatsBackfilled, scanOrdersForDate } from './daily_stats';
import { countOpenPaymentExceptions } from '../payments/payment_exceptions';

export interface DailySales {
  date: string;
  totalSales: number;
  kioskSales: number;
  staffSales: number;
  totalOrders: number;
  topItems: { name: string; qty: number }[];
  /** OPEN payment exceptions (verified money needing staff reconciliation), when read successfully. */
  openPaymentExceptions?: number;
  /** True when the pre-index fallback scan hit its cap: `openPaymentExceptions` covers only the newest window and may understate the backlog (D3). */
  openPaymentExceptionsCapped?: boolean;
}

/**
 * The OPEN payment-exception backlog for one report body, counted only once a
 * body will actually be produced. Best-effort (R2/D5): a failed count logs
 * and yields `undefined` so the backlog line is omitted rather than failing
 * the whole report. Zero-order days return `null` from
 * {@link aggregateDailySales} before this runs, so quiet days pay no count
 * at all (A2); the scheduled daily report counts once itself on that path.
 */
export async function readOpenPaymentBacklog(
  db: Parameters<typeof countOpenPaymentExceptions>[0],
): Promise<{ openPaymentExceptions?: number; openPaymentExceptionsCapped: boolean }> {
  try {
    const backlog = await countOpenPaymentExceptions(db);
    return {
      openPaymentExceptions: backlog.count,
      openPaymentExceptionsCapped: backlog.capped,
    };
  } catch (err) {
    logger.warn('Failed to count OPEN payment exceptions for the sales report; omitting the backlog line', err);
    return { openPaymentExceptionsCapped: false };
  }
}

export async function aggregateDailySales(dateLabel: string): Promise<DailySales | null> {
  const db = getFirestore();

  const [backfilled, daySnap] = await Promise.all([
    isDailyStatsBackfilled(db),
    db.collection('dailyStats').doc(dateLabel).get(),
  ]);
  if (backfilled) {
    if (!daySnap.exists) return null;
    const day = dayFromDoc(dateLabel, daySnap.data()!);
    if (day.orders <= 0) return null;
    const topItems = Object.values(day.items)
      .filter((it) => it.qty > 0)
      .map((it) => ({ name: itemKey(it.name || 'Unknown', it.variant), qty: it.qty }))
      .sort((a, b) => b.qty - a.qty);
    const backlog = await readOpenPaymentBacklog(db);
    return {
      date: dateLabel,
      totalSales: day.revenue,
      kioskSales: day.entryType.kiosk.revenue,
      staffSales: day.entryType.staff.revenue,
      totalOrders: day.orders,
      topItems,
      ...(backlog.openPaymentExceptions !== undefined ? { openPaymentExceptions: backlog.openPaymentExceptions } : {}),
      ...(backlog.openPaymentExceptionsCapped ? { openPaymentExceptionsCapped: true } : {}),
    };
  }

  const snapshot = await scanOrdersForDate(db, dateLabel);

  if (snapshot.length === 0) return null;

  let totalSales = 0;
  let kioskSales = 0;
  let staffSales = 0;
  let totalOrders = 0;
  const itemCounts: { [key: string]: number } = Object.create(null);

  for (const doc of snapshot) {
    const data = doc.data();
    if (!isCountableOrder(data)) continue;
    totalOrders += 1;
    const amount = finiteNumber(data.totalAmount);
    totalSales += amount;

    if (data.entryType === 'Staff') staffSales += amount;
    else kioskSales += amount;

    const rawItems = Array.isArray(data.items) ? data.items : [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      const key = itemKey(typeof item.name === 'string' && item.name ? item.name : 'Unknown', typeof item.variant === 'string' ? item.variant : undefined);
      const rawQty = finiteNumber(item.quantity || item.qty);
      itemCounts[key] = (itemCounts[key] || 0) + (rawQty > 0 ? rawQty : 1);
    }
  }

  if (totalOrders === 0) return null;

  const backlog = await readOpenPaymentBacklog(db);
  const result: DailySales = {
    date: dateLabel,
    totalSales,
    kioskSales,
    staffSales,
    totalOrders,
    topItems: Object.entries(itemCounts)
      .map(([name, qty]) => ({ name, qty }))
      .sort((a, b) => b.qty - a.qty)
  };
  if (backlog.openPaymentExceptions !== undefined) result.openPaymentExceptions = backlog.openPaymentExceptions;
  if (backlog.openPaymentExceptionsCapped) result.openPaymentExceptionsCapped = true;
  return result;
}

/** Shared Telegram body for the daily and manual sales reports. */
export function salesReportMessage(
  report: DailySales,
  opts: { title: string; subtitle?: string; footer?: string }
): string {
  const itemsList = report.topItems
    .slice(0, 10)
    .map(i => `  • ${escapeMd(i.name)}: *${i.qty}*`)
    .join('\n');

  // Surface the OPEN payment-exception backlog in every report (R2): verified
  // PayMongo money that could not attach to an order needs staff hands, and
  // until now it existed only as log lines. Omitted only when the count could
  // not be read (undefined). A capped pre-index scan may understate the
  // backlog — surface it even at count 0 so it is never read as "queue
  // clean" (D3).
  const openExceptionsLine = (() => {
    if (typeof report.openPaymentExceptions !== 'number') return '';
    if (report.openPaymentExceptions > 0) {
      // A capped count is a floor (D8): say "at least" instead of presenting
      // a window count as the exact backlog.
      const atLeast = report.openPaymentExceptionsCapped ? 'at least ' : '';
      return `\n⚠️ *${atLeast}${report.openPaymentExceptions} payment exception(s) OPEN* — verified PayMongo payments that could not attach to an order; review in Staff → Payments.`;
    }
    if (report.openPaymentExceptionsCapped) {
      return `\n⚠️ *Payment-exception backlog check incomplete* — the newest-window scan hit its cap before confirming the OPEN count; review Staff → Payments.`;
    }
    return '';
  })();

  return [
    `📊 *${opts.title} — ${escapeMd(report.date)}*`,
    ...(opts.subtitle ? [opts.subtitle] : []),
    '',
    `💰 *Total Sales:* ₱*${escapeMd(report.totalSales.toString())}*`,
    `🛒 *Total Orders:* ${report.totalOrders}`,
    '',
    `🏷 *Breakdown:*`,
    `  • Kiosk Orders: ₱${escapeMd(report.kioskSales.toString())}`,
    `  • Walk\\-in/Staff: ₱${escapeMd(report.staffSales.toString())}`,
    ...(openExceptionsLine ? ['', openExceptionsLine] : []),
    '',
    `🔥 *Top Items:*`,
    itemsList,
    ...(opts.footer ? ['', opts.footer] : []),
  ].join('\n');
}
