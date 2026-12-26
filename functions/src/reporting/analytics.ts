import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import { phtDateLabel, emptyChannel, addToChannel, isCountableOrder, itemKey, finiteNumber } from '../util';
import { requireStaffAsync } from '../util/security';
import { dayFromDoc, emptyDay, isDailyStatsBackfilled, salesAnalyticsFromDay, scanOrdersForDate } from './daily_stats';

// 120s: the client deadline is 150s, so a slow-but-finite scan completes client-side too.
export const getSalesAnalytics = onCall({ timeoutSeconds: 120 }, async (request) => {
  await requireStaffAsync(request);
  const db = getFirestore();
  try {
    const dateLabel = phtDateLabel();
    logger.info(`Fetching sales analytics for dateLabel: ${dateLabel}`);

    const [backfilled, daySnap] = await Promise.all([
      isDailyStatsBackfilled(db),
      db.collection('dailyStats').doc(dateLabel).get(),
    ]);
    if (backfilled) {
      const day = daySnap.exists ? dayFromDoc(dateLabel, daySnap.data()!) : emptyDay(dateLabel);
      return salesAnalyticsFromDay(dateLabel, day);
    }

    const snapshot = await scanOrdersForDate(db, dateLabel);

    let totalRevenue = 0;
    let totalItemsSold = 0;
    let orderCount = 0;
    const channel = emptyChannel();
    const itemCounts: { [key: string]: number } = Object.create(null);

    for (const doc of snapshot) {
      const data = doc.data();
      if (!isCountableOrder(data)) continue;
      orderCount += 1;
      const totalAmount = finiteNumber(data.totalAmount);
      totalRevenue += totalAmount;
      addToChannel(channel, data.type || 'Pickup', totalAmount);

      const rawItems = Array.isArray(data.items) ? data.items : [];
      for (const item of rawItems) {
        if (!item || typeof item !== 'object') continue;
        const name = typeof item.name === 'string' && item.name ? item.name : 'Unknown';
        const key = itemKey(name, typeof item.variant === 'string' ? item.variant : undefined);
        const rawQty = finiteNumber(item.quantity || item.qty);
        const qty = rawQty > 0 ? rawQty : 1;
        totalItemsSold += qty;
        itemCounts[key] = (itemCounts[key] || 0) + qty;
      }
    }

    const topItems = Object.entries(itemCounts)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);

    return {
      success: true,
      dateLabel,
      totalRevenue,
      totalItemsSold,
      orderCount,
      averageOrderValue: orderCount > 0 ? Math.round(totalRevenue / orderCount) : 0,
      breakdown: {
        walkIn: channel.walkIn,
        delivery: channel.delivery,
        pickup: channel.pickup,
        others: channel.others,
      },
      topItems
    };
  } catch (error: any) {
    if (error instanceof HttpsError) throw error;
    logger.error('Error getting sales analytics:', error);
    throw new HttpsError('internal', 'Failed to retrieve sales analytics');
  }
});
