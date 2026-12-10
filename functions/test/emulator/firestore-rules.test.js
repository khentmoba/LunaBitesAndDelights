// Firestore security rules regression tests. Run with: npm run test:rules
// (executes against the Firestore emulator; never touches production).
const { describe, test, before, after, beforeEach } = require('node:test');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} = require('@firebase/rules-unit-testing');
const {
  Timestamp,
  doc,
  collection,
  addDoc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
} = require('firebase/firestore');

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error('Run via `npm run test:rules` (needs the Firestore emulator).');
}

let testEnv;
before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'lunaexpress-test',
    firestore: {
      rules: readFileSync(
        process.env.FIRESTORE_RULES_FILE || resolve(__dirname, '../../../firestore.rules'),
        'utf8',
      ),
    },
  });
});
after(() => testEnv.cleanup());
beforeEach(() => testEnv.clearFirestore());

const anon = () => testEnv.unauthenticatedContext().firestore();
const user = (uid, claims = {}) => testEnv.authenticatedContext(uid, claims).firestore();
const seed = (path, data) =>
  testEnv.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), path), data));

const order = (over = {}) => ({
  customerName: 'Ana',
  items: [{ name: 'Shawarma Wrap', price: 99, quantity: 1 }],
  totalAmount: 99,
  ...over,
});

describe('orders: server-only, no client reads or writes (SEC-01)', () => {
  const staff = () => user('staff_ana', { role: 'staff' });
  const admin = () => user('staff_admin', { role: 'admin' });

  test('nobody can create an order, including staff', async () => {
    await assertFails(addDoc(collection(anon(), 'orders'), order()));
    await assertFails(addDoc(collection(staff(), 'orders'), order({ type: 'Walk-In', entryType: 'Staff', paymentStatus: 'PAID' })));
    await assertFails(addDoc(collection(admin(), 'orders'), order({ type: 'Walk-In', entryType: 'Staff', paymentStatus: 'PAID' })));
  });

  test('the historical checkout payloads can no longer be written by a client', async () => {
    const dir = resolve(__dirname, '../fixtures/checkout');
    for (const name of ['kiosk-cash', 'kiosk-gcash', 'staff-cash', 'staff-gcash']) {
      const payload = JSON.parse(readFileSync(resolve(dir, `${name}.json`), 'utf8'));
      payload.timestamp = Timestamp.fromDate(new Date(payload.timestamp));
      await assertFails(addDoc(collection(anon(), 'orders'), payload));
    }
  });

  test('nobody can read, update or delete an order', async () => {
    await seed('orders/o1', order());
    for (const db of [anon(), staff(), admin()]) {
      const ref = doc(db, 'orders/o1');
      await assertFails(getDoc(ref));
      await assertFails(updateDoc(ref, { totalAmount: 1 }));
      await assertFails(deleteDoc(ref));
    }
  });
});

describe('kds_orders: staff read the kitchen mirror, nobody writes', () => {
  const mirror = { orderNumber: 'LU-1', status: 'Pending', ts: Timestamp.now() };
  test('staff and admin can get and list', async () => {
    await seed('kds_orders/o1', mirror);
    for (const role of ['staff', 'admin']) {
      const db = user(`staff_${role}`, { role });
      await assertSucceeds(getDoc(doc(db, 'kds_orders/o1')));
      await assertSucceeds(getDocs(collection(db, 'kds_orders')));
    }
  });
  test('anon, customers and riders cannot read', async () => {
    await seed('kds_orders/o1', mirror);
    for (const db of [anon(), user('cust1'), user('rider1', { riderStatus: 'approved' }), user('x', { role: 'rider' })]) {
      await assertFails(getDoc(doc(db, 'kds_orders/o1')));
      await assertFails(getDocs(collection(db, 'kds_orders')));
    }
  });
  test('even admins cannot write the mirror', async () => {
    await seed('kds_orders/o1', mirror);
    const db = user('staff_admin', { role: 'admin' });
    await assertFails(setDoc(doc(db, 'kds_orders/o2'), mirror));
    await assertFails(updateDoc(doc(db, 'kds_orders/o1'), { status: 'Ready' }));
    await assertFails(deleteDoc(doc(db, 'kds_orders/o1')));
  });
  test('derived stats collections stay server-only', async () => {
    const db = user('staff_admin', { role: 'admin' });
    for (const path of ['dailyStats/2026-11-15', 'stats_events/e1', 'stats_meta/dailyStats']) {
      await seed(path, { orders: 1 });
      await assertFails(getDoc(doc(db, path)));
      await assertFails(setDoc(doc(db, path), { orders: 2 }));
    }
  });
});

describe('config: public read of the menu projections only, no enumeration', () => {
  test('anon can get the two menu docs, cannot get others, list, or write', async () => {
    await seed('config/menuOverrides', { open: true });
    await seed('config/menuPublic', { open: true });
    await seed('config/secretThing', { open: true });
    await assertSucceeds(getDoc(doc(anon(), 'config/menuOverrides')));
    await assertSucceeds(getDoc(doc(anon(), 'config/menuPublic')));
    await assertFails(getDoc(doc(anon(), 'config/secretThing')));
    await assertFails(getDocs(collection(anon(), 'config')));
    await assertFails(setDoc(doc(anon(), 'config/hack'), { open: false }));
    await assertFails(updateDoc(doc(anon(), 'config/menuOverrides'), { open: false }));
  });
});

describe('staff_accounts + login_attempts: server only', () => {
  test('everyone denied, even staff', async () => {
    await seed('staff_accounts/boss', { pin: 'x' });
    await assertFails(getDoc(doc(anon(), 'staff_accounts/boss')));
    await assertFails(getDoc(doc(user('u1', { role: 'staff' }), 'staff_accounts/boss')));
    await assertFails(setDoc(doc(anon(), 'login_attempts/k'), { fails: 1 }));
    await assertFails(getDoc(doc(user('u1'), 'login_attempts/k')));
  });
});

// SEC-02: the pasugo board feature was removed (56daf4c) and its rule blocks
// deleted; the collections are empty in prod and fall through to default deny.
describe('pasugo_errands / pasugo_sessions / riders: removed feature, fully denied', () => {
  const errand = {
    customerName: 'Ana',
    customerPhone: '09171234567',
    pinHash: 'abc',
    message: 'Pick up meds',
    status: 'available',
  };
  test('nobody can list, create, or touch errands any more', async () => {
    await seed('pasugo_errands/e1', errand);
    for (const db of [anon(), user('cust1'), user('staff_ana', { role: 'staff' })]) {
      await assertFails(getDocs(collection(db, 'pasugo_errands')));
      await assertFails(addDoc(collection(db, 'pasugo_errands'), errand));
      await assertFails(getDoc(doc(db, 'pasugo_errands/e1')));
      await assertFails(updateDoc(doc(db, 'pasugo_errands/e1'), { status: 'cancelled' }));
    }
  });

  test('sessions, chat, and rider accounts are denied too', async () => {
    await seed('pasugo_sessions/s1', { errandId: 'e1', riderId: 'rider_1', customerPhone: '09171234567', status: 'active' });
    const msg = { sender: 'rider', text: 'On the way', timestamp: Timestamp.now(), type: 'text' };
    await assertFails(addDoc(collection(anon(), 'pasugo_sessions/s1/messages'), msg));
    await assertFails(addDoc(collection(user('rider_1'), 'pasugo_sessions/s1/messages'), msg));
    await assertFails(addDoc(collection(user('staff_ana', { role: 'staff' }), 'pasugo_sessions/s1/messages'), msg));
    await assertFails(getDoc(doc(user('rider_1'), 'riders/rider_1')));
    await assertFails(setDoc(doc(user('rider_1'), 'riders/rider_1'), { status: 'pending', isActive: true, name: 'R', phone: '0917' }));
  });
});

describe('default deny', () => {
  test('unknown collections denied', async () => {
    await assertFails(getDoc(doc(anon(), 'whatever/w1')));
    await assertFails(setDoc(doc(anon(), 'whatever/w1'), { a: 1 }));
  });
});
