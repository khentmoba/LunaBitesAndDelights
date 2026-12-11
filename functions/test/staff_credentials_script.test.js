// The credential reset script is the second way staff PINs get set (the first
// is updateStaffPin). PIN sign-in scans accounts and signs in as the first
// match, so a PIN shared with another account can hand a staffer the admin
// session; the script must refuse it exactly like the callable does.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs, resetStaffCredentials, findPinOwner } = require('../scripts/reset-staff-credentials');
const { hashPasswordAsync } = require('../lib/util/security');

/** Minimal stand-in for the Firestore surface the script touches. */
function fakeDb(accounts = {}) {
  const docs = new Map(Object.entries(accounts).map(([id, data]) => [id, { ...data }]));
  const writes = [];
  return {
    docs,
    writes,
    collection(name) {
      assert.equal(name, 'staff_accounts');
      let limitN = Infinity;
      let cursorId = null;
      const query = {
        select() {
          return query;
        },
        orderBy() {
          return query;
        },
        limit(n) {
          limitN = n;
          return query;
        },
        startAfter(doc) {
          cursorId = doc.id;
          return query;
        },
        async get() {
          const sorted = [...docs.entries()].sort(([a], [b]) => a.localeCompare(b));
          const start = cursorId ? sorted.findIndex(([id]) => id === cursorId) + 1 : 0;
          const slice = sorted.slice(start, start + limitN);
          return {
            empty: slice.length === 0,
            docs: slice.map(([id, data]) => ({ id, get: (field) => data[field] })),
          };
        },
      };
      return {
        ...query,
        doc(id) {
          return {
            async set(update, options) {
              writes.push({ id, update, options });
              docs.set(id, { ...(docs.get(id) || {}), ...update });
            },
          };
        },
      };
    },
  };
}

describe('reset-staff-credentials script', () => {
  test('parses the documented flags (secrets stay in the environment, F12)', () => {
    assert.deepEqual(parseArgs(['--username', 'admin', '--role', 'admin']), {
      username: 'admin',
      role: 'admin',
    });
  });

  test('parseArgs refuses secret flags instead of leaking them via argv (F12)', () => {
    // A --password/--pin flag lands in shell history and the process list;
    // the env path (STAFF_PASSWORD / STAFF_PIN) is the only accepted form.
    assert.throws(() => parseArgs(['--username', 'admin', '--pin', '654321']), /not accepted/);
    assert.throws(() => parseArgs(['--username', 'admin', '--password', 'hunter2hunter']), /not accepted/);
    assert.throws(() => parseArgs(['--password']), /not accepted/);
  });

  test('parseArgs throws when a flag value is missing instead of falling back to env credentials', () => {
    assert.throws(() => parseArgs(['--username', 'admin', '--role']), /Missing value for --role/);
    assert.throws(() => parseArgs(['--role', '--username', 'admin']), /Missing value for --role/);
  });

  test('refuses a PIN that another account already uses', async () => {
    const db = fakeDb({
      admin: { pinHash: await hashPasswordAsync('052400') },
      staff1: { pinHash: await hashPasswordAsync('888800') },
    });
    assert.equal(await findPinOwner(db, '888800', 'staff1'), null, 'the account being updated does not count');
    assert.equal(await findPinOwner(db, '888800', 'admin'), 'staff1');
    await assert.rejects(
      resetStaffCredentials(db, { username: 'admin', pin: '888800' }),
      /already used by staff account "staff1"/,
    );
    assert.equal(db.writes.length, 0, 'nothing may be written when the PIN is rejected');
  });

  test('finds a PIN owner beyond the first 50 accounts', async () => {
    const otherHash = await hashPasswordAsync('000000');
    const accounts = {};
    for (let i = 0; i < 60; i++) {
      accounts[`acct${String(i).padStart(2, '0')}`] = { pinHash: otherHash };
    }
    accounts.acct59 = { pinHash: await hashPasswordAsync('777700') };
    const db = fakeDb(accounts);
    assert.equal(await findPinOwner(db, '777700', 'admin'), 'acct59', 'the duplicate scan must page past 50 accounts');
    await assert.rejects(
      resetStaffCredentials(db, { username: 'admin', pin: '777700' }),
      /already used by staff account "acct59"/,
    );
    assert.equal(db.writes.length, 0, 'nothing may be written when the PIN is rejected');
  });

  test('allows the account to keep its own PIN while rotating the password', async () => {
    const db = fakeDb({ admin: { pinHash: await hashPasswordAsync('052400'), role: 'admin' } });
    const result = await resetStaffCredentials(db, { username: 'admin', password: 'aFreshPassword1', pin: '052400' });
    assert.equal(result.username, 'admin');
    assert.equal(result.passwordUpdated, true);
    assert.equal(result.pinUpdated, true);
    assert.equal(db.writes.length, 1);
    const write = db.writes[0];
    assert.equal(write.id, 'admin');
    assert.equal(write.options.merge, true);
    assert.ok(String(write.update.passwordHash).startsWith('scrypt$'));
    assert.ok(String(write.update.pinHash).startsWith('scrypt$'));
  });

  test('rejects malformed usernames, roles and PINs before any write', async () => {
    const db = fakeDb();
    await assert.rejects(resetStaffCredentials(db, { username: 'a', pin: '123456' }), /Invalid --username/);
    await assert.rejects(resetStaffCredentials(db, { username: 'admin', role: 'owner', pin: '123456' }), /Invalid --role/);
    await assert.rejects(resetStaffCredentials(db, { username: 'admin', pin: '12' }), /Invalid PIN/);
    await assert.rejects(resetStaffCredentials(db, { username: 'admin', pin: '12345' }), /Invalid PIN/, '5-digit PINs are below the 6-digit floor');
    await assert.rejects(resetStaffCredentials(db, { username: 'admin' }), /Provide at least one/);
    assert.equal(db.writes.length, 0);
  });
});
