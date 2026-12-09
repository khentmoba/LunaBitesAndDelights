// Representative workload over pure functions in functions/lib (compiled JS).
// Synthetic data only. Run: node .fast-probe.mjs  (from repo root, with functions/lib built)
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '') + '\\';
const F = (p) => require(join(root, 'functions', 'lib', p));

const daily = F('reporting/daily_stats.js');
const util = F('util.js');
const telegram = F('telegram_api.js');
const feesFns = F('orders/fees.js');
const notif = F('orders/notification_format.js');
const place = F('orders/place_order.js');
const overrides = F('menu/overrides.js');
const paymongo = F('payments/paymongo.js');
const idem = F('orders/idempotency.js');

const MENU = ['Adobong Manok','Sinigang na Baboy','Chicken Poppers','Shawarma Rice','Fries Large','Burger Solo','Halo-Halo','Iced Tea','Lumpiang Togue','Pancit Malabon'];
const VARIANTS = ['Regular','Large','Spicy','Sweet',''];
function mkOrder(i) {
  const items = [];
  const n = 1 + (i % 5);
  for (let k = 0; k < n; k++) {
    items.push({
      name: MENU[(i + k * 3) % MENU.length],
      variant: VARIANTS[(i + k) % VARIANTS.length],
      price: 45 + ((i * 7 + k * 13) % 180),
      quantity: 1 + ((i + k) % 4),
      qty: 1 + ((i + k) % 4),
    });
  }
  const totalAmount = items.reduce((s, it) => s + it.price * it.quantity, 0);
  return {
    status: i % 17 === 0 ? 'Cancelled' : 'Pending',
    paymentMethod: i % 3 === 0 ? 'GCash' : 'Cash',
    paymentStatus: i % 3 === 0 && i % 17 !== 0 ? 'PAID' : (i % 3 === 0 ? 'AWAITING_PAYMENT' : 'PAID'),
    type: ['Pickup','Delivery','Walk-In','Others'][i % 4],
    entryType: i % 2 ? 'Staff' : 'Kiosk',
    dateLabel: `2026-12-${String(1 + (i % 9)).padStart(2, '0')}`,
    timestamp: new Date(1767225600000 + i * 60000).toISOString(),
    totalAmount,
    items,
  };
}
const ORDERS = Array.from({ length: 2000 }, (_, i) => mkOrder(i));
const NOTIF_DATA = {
  orderNumber: 'LU-261210-093045-A1B2C3',
  customerName: 'Maria Clara Dela Cruz',
  customerAddress: '123 Mabini Street, Barangay Poblacion, Butuan City, Agusan del Norte',
  customerPhone: '09171234567',
  items: MENU.slice(0, 5).map((name, k) => ({ name, variant: VARIANTS[k % VARIANTS.length], price: 85 + k * 20, quantity: 1 + (k % 3) })),
  total: 1245,
  timeStr: '12/10/2026, 9:30:45 AM',
  orderType: 'Delivery',
  fees: [{ label: 'Delivery fee', amount: 50 }, { label: 'Lunch box', amount: 20 }],
  feesTotal: 70,
  paymentMethod: 'GCash',
  paymentStatus: 'PAID',
  lat: 9.020509, lng: 125.517591,
};
const FP_INPUT = {
  entryType: 'Kiosk', type: 'Delivery', paymentMethod: 'GCash',
  customerName: 'Maria Clara Dela Cruz', customerPhone: '09171234567',
  customerAddress: '123 Mabini Street, Barangay Poblacion',
  lat: 9.020509, lng: 125.517591,
  items: MENU.slice(0, 6).map((name, k) => ({ name, variant: VARIANTS[k % VARIANTS.length], price: 85 + k * 15, quantity: 1 + (k % 3) })),
  fees: [{ label: 'Delivery fee', amount: 50 }],
};
const BIG_TEXT = Array.from({ length: 400 }, (_, i) => `Order ${i} — ${MENU[i % MENU.length]} ₱${100 + i} **paid** [link](https://example.com/a_b-c~d)`).join('\n');
const LONG_SUBTOTAL_TEXT = 'Subtotal ₱1,234.56 — delivery_fee (rush) *urgent* #tag | pipe {brace} +plus =eq >gt <lt'.repeat(40);

let sink = 0;
const t0 = Date.now();

// 1) Daily aggregation over a large order set (backfill + lifetime paths)
for (let r = 0; r < 30; r++) {
  const days = daily.daysFromOrders(ORDERS);
  const rep = daily.lifetimeReportFromDays(days.values(), { start: '2026-12-01', end: '2026-12-09', isAllTime: false });
  sink += rep.summary.totalRevenue + rep.topItems.length;
  const day = [...days.values()][3];
  if (day) sink += daily.salesAnalyticsFromDay(day.date, day).totalRevenue;
}

// 2) Per-order contribution / deltas (Firestore trigger path)
for (let r = 0; r < 4000; r++) {
  const o = ORDERS[r % ORDERS.length];
  const c = daily.contributionOf(o);
  if (c) {
    const d = daily.dayDeltas(o, { ...o, status: 'Preparing' });
    sink += d.size + c.itemsSold;
  }
}

// 3) Telegram markdown escaping / stripping / splitting
for (let r = 0; r < 3000; r++) {
  sink += telegram.escapeMd(BIG_TEXT).length;
  sink += telegram.stripMarkdownV2(telegram.escapeMd(LONG_SUBTOTAL_TEXT)).length;
  sink += telegram.splitTelegramMessage(BIG_TEXT + '\n' + LONG_SUBTOTAL_TEXT, 3800).length;
  sink += telegram.redactSecret(BIG_TEXT, 'LU-261210').length;
}

// 4) Order fingerprints (SHA-256 over canonical JSON) — placeOrder dedupe path
for (let r = 0; r < 8000; r++) {
  sink += place.orderPayloadFingerprint(FP_INPUT).length;
  sink += place.orderIdentityFingerprint(FP_INPUT).length;
  sink += place.orderCartFingerprint(FP_INPUT).length;
  sink += place.matchesIdempotencyHash({ idempotencyHash: 'x', entryType: 'Kiosk' }, 'a', 'b', 'Kiosk') ? 1 : 0;
  sink += place.haversineKm(9.02, 125.51, 9.12, 125.54);
  sink += place.isValidPhMobile('0917 123-4567') ? 1 : 0;
}
for (let r = 0; r < 2000; r++) {
  const existing = { entryType: 'Kiosk', type: 'Delivery', paymentMethod: 'GCash', lat: 9.02, lng: 125.51, items: FP_INPUT.items, fees: FP_INPUT.fees, idempotencyHash: 'nope' };
  sink += place.matchesIdempotentOrder(existing, 'a', 'b', 'Kiosk', 'c', 'd') ? 1 : 0;
}

// 5) Fee validation / totals (per fee edit + per order write)
for (let r = 0; r < 6000; r++) {
  sink += feesFns.feesTotalOf(NOTIF_DATA.fees);
  sink += feesFns.itemsTotalOf(FP_INPUT.items);
  sink += feesFns.sameFees(NOTIF_DATA.fees, NOTIF_DATA.fees) ? 1 : 0;
  try { sink += feesFns.normalizeStoredFees(NOTIF_DATA.fees).length; } catch {}
}

// 6) Notification formatting (Telegram order alerts)
for (let r = 0; r < 4000; r++) {
  sink += notif.formatOrderNotification(NOTIF_DATA).length;
  sink += notif.formatDeliverySummaryCaption(NOTIF_DATA).length;
  sink += notif.itemLines(NOTIF_DATA.items).length;
  sink += notif.redactUrlSecrets('GET https://maps.googleapis.com/x?key=AIzaSySECRET123&zoom=17 token=abc123 failed').length;
}

// 7) Menu override normalization (per menu-config load / staff edit)
const rawOverrides = {};
for (let i = 0; i < 120; i++) rawOverrides['item_' + i] = { outOfStock: i % 5 === 0, price: 100 + i };
const rawCustom = {};
for (let i = 0; i < 20; i++) {
  rawCustom[`custom_item_${i}`] = {
    name: `Custom Dish ${i}`, description: 'Chef special plate with rice', price: 120 + i * 5,
    sectionId: i % 3 === 0 ? 'drinks' : 'sulit_meals',
    subGroupId: i % 3 === 0 ? 'header_coolers' : undefined,
    imageDataUrl: 'data:image/png;base64,' + 'A'.repeat(4000),
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z',
  };
}
for (let r = 0; r < 1500; r++) {
  sink += Object.keys(overrides.normalizeMenuOverrides(rawOverrides)).length;
  sink += Object.keys(overrides.normalizeCustomMenuItems(rawCustom)).length;
  sink += Object.keys(overrides.buildMenuPublicCustomItems(overrides.normalizeCustomMenuItems(rawCustom))).length;
}

// 8) PayMongo pure helpers (per webhook / verify poll)
const PAYMENTS = [
  { id: 'pay_1', attributes: { status: 'paid', amount: 124500, currency: 'PHP' } },
  { id: 'pay_2', attributes: { status: 'failed', amount: 100, currency: 'PHP' } },
];
for (let r = 0; r < 6000; r++) {
  sink += paymongo.hasPaidPayment(PAYMENTS) ? 1 : 0;
  sink += paymongo.hasFailedPayment(PAYMENTS) ? 1 : 0;
  sink += paymongo.paidPaymentAmountCentavos(PAYMENTS) ?? 0;
  sink += paymongo.hasPaidPaymentForAmount(PAYMENTS, 1245) ? 1 : 0;
  sink += paymongo.hasMatchingCheckoutSession({ checkoutSessionId: 'cs_test_123' }, 'cs_test_123') ? 1 : 0;
  sink += idem.matchesIdempotentOrderDocId('ord' + 'a'.repeat(28), 'Ab3dEf7hIjKlMnOpQrStUvWxYz012345') ? 1 : 0;
}

// 9) Misc pure helpers
for (let r = 0; r < 8000; r++) {
  sink += util.finiteNumber(ORDERS[r % ORDERS.length].totalAmount);
  sink += util.isCountableOrder(ORDERS[r % ORDERS.length]) ? 1 : 0;
  sink += util.itemKey(MENU[r % MENU.length], VARIANTS[r % VARIANTS.length]).length;
  sink += util.phtDateLabel(new Date(1767225600000 + r * 1000)).length;
  sink += daily.safeDateLabel('2026-12-10').length;
  sink += daily.statsItemKey('Siomai/Rice', 'Large').length;
}

console.log(`done in ${Date.now() - t0}ms sink=${sink}`);
