// One-time backfill for the views the onOrderWritten trigger maintains.
// Run once after the trigger is deployed, ideally outside opening hours:
//
//   cd functions && npm run build
//   node scripts/backfill-derived-views.js           # dry run: reads, prints, writes nothing
//   node scripts/backfill-derived-views.js --apply   # writes dailyStats, kds_orders, stats_meta
//
// Auth: GOOGLE_APPLICATION_CREDENTIALS (service account) or gcloud ADC.
// Reads every order once. Rewrites each dailyStats day from scratch, mirrors
// the last 7 days of orders into kds_orders, then marks stats_meta/dailyStats
// so getLifetimeSalesReport switches from scanning orders to reading dailyStats.
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp, FieldPath } = require('firebase-admin/firestore');
const { contributionOf, emptyDay, applyToDay } = require('../lib/reporting/daily_stats');
const { phtDateLabel } = require('../lib/util');
const { isOrderVisibleInKds } = require('../lib/orders/kds');
const { kdsMirrorDoc, KDS_MIRROR_TTL_MS } = require('../lib/orders/derived');

const KDS_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const ORDERS_PAGE_SIZE = 1000;
// Bounded retries for drift detected after the bulk write: an order landing
// mid-write means the views just written are already stale, so rescan and
// rewrite from the drifted set instead of throwing on every busy-hour run.
const BACKFILL_MAX_ATTEMPTS = 3;

/** FNV-1a fingerprint over `id@updateTimeMs` pairs: changes if any order is
 * inserted, deleted, or updated (e.g. a late GCash payment lands mid-scan). */
function ordersFingerprint(docs, hash = 0x811c9dc5) {
  let h = hash;
  for (const d of docs) {
    const ms = d.updateTime instanceof Timestamp ? d.updateTime.toMillis() : 0;
    const key = `${d.id}@${ms}\n`;
    for (let i = 0; i < key.length; i++) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h >>> 0;
}

async function fingerprintOrders(db) {
  let hash = 0x811c9dc5;
  let count = 0;
  let lastDoc = null;
  for (;;) {
    // .select() with no fields projects only the document name: the
    // fingerprint consumes just id + updateTime (doc metadata, unaffected by
    // projection), so skip downloading every full order doc twice per attempt.
    let query = db.collection('orders').orderBy(FieldPath.documentId()).select().limit(ORDERS_PAGE_SIZE);
    if (lastDoc) query = query.startAfter(lastDoc);
    const page = await query.get();
    if (page.empty) break;
    hash = ordersFingerprint(page.docs, hash);
    count += page.docs.length;
    lastDoc = page.docs[page.docs.length - 1];
    if (page.size < ORDERS_PAGE_SIZE) break;
  }
  return `${count}:${hash}`;
}

async function scanOrders(db, cutoff) {
  const days = new Map();
  const recent = [];
  let ordersRead = 0;
  let scanHash = 0x811c9dc5;
  let lastDoc = null;

  for (;;) {
    let query = db.collection('orders').orderBy(FieldPath.documentId()).limit(ORDERS_PAGE_SIZE);
    if (lastDoc) query = query.startAfter(lastDoc);
    const page = await query.get();
    if (page.empty) break;
    scanHash = ordersFingerprint(page.docs, scanHash);

    for (const d of page.docs) {
      ordersRead += 1;
      const data = d.data();
      const c = contributionOf(data);
      if (c) {
        let day = days.get(c.date);
        if (!day) days.set(c.date, (day = emptyDay(c.date)));
        applyToDay(day, c, 1);
      }
      const ts = d.get('timestamp');
      if (ts instanceof Timestamp && ts.toMillis() >= cutoff && isOrderVisibleInKds(data)) {
        recent.push({ id: d.id, data, tsMs: ts.toMillis() });
      }
    }

    lastDoc = page.docs[page.docs.length - 1];
    if (page.size < ORDERS_PAGE_SIZE) break;
  }

  return { days, recent, ordersRead, fingerprint: `${ordersRead}:${scanHash >>> 0}` };
}

async function backfill(db, { apply = false, skipToday = false, log = console.log } = {}) {
  const cutoff = Date.now() - KDS_LOOKBACK_MS;
  const todayLabel = skipToday ? phtDateLabel() : null;

  for (let attempt = 1; attempt <= BACKFILL_MAX_ATTEMPTS; attempt++) {
    const { days, recent, ordersRead, fingerprint: scannedFingerprint } = await scanOrders(db, cutoff);

    // Page dailyStats by document ID (same pattern as fingerprintOrders)
    // instead of loading the whole collection into memory: only ids/refs
    // are needed for the stale-day delete pass, and the collection is
    // design-capped but nothing here should depend on that staying true.
    const stale = [];
    {
      let lastDoc = null;
      for (;;) {
        let query = db.collection('dailyStats').orderBy(FieldPath.documentId()).limit(ORDERS_PAGE_SIZE);
        if (lastDoc) query = query.startAfter(lastDoc);
        const page = await query.get();
        if (page.empty) break;
        for (const d of page.docs) {
          if (!days.has(d.id) && d.id !== todayLabel) stale.push({ id: d.id, ref: d.ref });
        }
        lastDoc = page.docs[page.docs.length - 1];
        if (page.size < ORDERS_PAGE_SIZE) break;
      }
    }
    if (todayLabel) days.delete(todayLabel);

    const summary = {
      mode: apply ? 'apply' : 'dry-run',
      ordersRead,
      dailyStatsDays: days.size,
      ...(todayLabel ? { skippedTodayDate: todayLabel } : {}),
      staleDailyStatsDeleted: stale.length,
      kdsMirrorDocs: recent.length,
      revenue: [...days.values()].reduce((s, d) => s + d.revenue, 0),
      countableOrders: [...days.values()].reduce((s, d) => s + d.orders, 0),
    };
    log(JSON.stringify(summary, null, 2));
    if (!apply) return summary;

    // Whole-day docs are rewritten below; an order the trigger counted after
    // the scan (but before the bulk write) would be overwritten by the stale
    // value, and the stats_events guard would stop the trigger re-applying it.
    // Re-fingerprint the order set right before writing and abort on any drift
    // so the operator reruns outside opening hours instead of losing a sale.
    const rescanned = await fingerprintOrders(db);
    if (rescanned !== scannedFingerprint) {
      throw new Error(
        `orders changed during the backfill scan (scan ${scannedFingerprint}, now ${rescanned}); ` +
        'nothing was written. Rerun outside opening hours.',
      );
    }

    const writer = db.bulkWriter();
    for (const [date, day] of days) writer.set(db.collection('dailyStats').doc(date), { ...day, updatedAt: Timestamp.now() });
    for (const d of stale) writer.delete(d.ref);
    for (const { id, data, tsMs } of recent) {
      writer.set(db.collection('kds_orders').doc(id), {
        ...kdsMirrorDoc(id, data),
        sourceEventMs: tsMs,
        expireAt: Timestamp.fromMillis(tsMs + KDS_MIRROR_TTL_MS),
      });
    }
    await writer.close();
    // An order landing between the pre-write fingerprint and writer.close()
    // overwrites the just-written views with a stale recomputation; the
    // stats_events guard then stops the trigger re-applying its delta.
    // Re-fingerprint now: on drift, loop and rescan+rewrite from the drifted
    // set (bounded) instead of throwing with stale views already written.
    // stats_meta is marked only after a clean post-write fingerprint.
    const afterWrites = await fingerprintOrders(db);
    if (afterWrites !== scannedFingerprint) {
      if (attempt < BACKFILL_MAX_ATTEMPTS) {
        log(`Orders changed during the backfill write (scan ${scannedFingerprint}, now ${afterWrites}); rescanning and rewriting (attempt ${attempt + 1}/${BACKFILL_MAX_ATTEMPTS}).`);
        continue;
      }
      throw new Error(
        `orders kept changing during the backfill writes after ${BACKFILL_MAX_ATTEMPTS} attempts ` +
        `(scan ${scannedFingerprint}, now ${afterWrites}); derived views may be stale and stats_meta was not marked. ` +
        'Rerun outside opening hours.',
      );
    }
    await db.doc('stats_meta/dailyStats').set({ backfilledAt: Timestamp.now(), ordersRead });
    log('Backfill written; getLifetimeSalesReport now reads dailyStats.');
    return summary;
  }
}

module.exports = { backfill, fingerprintOrders, ordersFingerprint };

if (require.main === module) {
  if (!getApps().length) initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'lunaexpress' });
  backfill(getFirestore(), {
    apply: process.argv.includes('--apply'),
    skipToday: !process.argv.includes('--include-today'),
  })
    .then(() => process.exit(0))
    .catch((e) => { console.error(e); process.exit(1); });
}
