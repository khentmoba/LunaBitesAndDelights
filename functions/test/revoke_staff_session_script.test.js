// The revocation script is the operator-side close for audit A5: demoting or
// deleting a staff_accounts doc does not invalidate a live token's role claim,
// so an owner must be able to kill sessions immediately. The script must map
// usernames to staff_ UIDs, refuse non-staff targets, and honor dry-run.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs, resolveStaffUid, revokeStaffSession } = require('../scripts/revoke-staff-session');

describe('revoke-staff-session script', () => {
  test('parses --username / --uid / --apply and fails loud on a missing value', () => {
    assert.deepEqual(parseArgs(['--username', 'anna']), { username: 'anna' });
    assert.deepEqual(parseArgs(['--username', 'anna', '--apply']), { username: 'anna', apply: true });
    assert.deepEqual(parseArgs(['--uid', 'staff_anna', '--apply']), { uid: 'staff_anna', apply: true });
    assert.throws(() => parseArgs(['--username']), /Missing value for --username/);
    assert.throws(() => parseArgs(['--username', '--apply']), /Missing value for --username/);
    assert.throws(() => parseArgs(['--uid']), /Missing value for --uid/);
  });

  test('maps a username to its staff_ UID and rejects invalid input', () => {
    assert.equal(resolveStaffUid({ username: 'Anna' }), 'staff_anna');
    assert.equal(resolveStaffUid({ username: '  admin  ' }), 'staff_admin');
    assert.equal(resolveStaffUid({ uid: 'staff_anna' }), 'staff_anna');
    assert.throws(() => resolveStaffUid({}), /Invalid --username/);
    assert.throws(() => resolveStaffUid({ username: 'a' }), /Invalid --username/);
    assert.throws(() => resolveStaffUid({ username: '__x__' }), /Invalid --username/);
    assert.throws(() => resolveStaffUid({ uid: 'cust_1' }), /non-staff UID/);
  });

  test('dry run reports without revoking; apply revokes exactly once', async () => {
    const calls = [];
    const auth = {
      async revokeRefreshTokens(uid) {
        calls.push(uid);
      },
    };
    const dry = await revokeStaffSession(auth, { username: 'anna' });
    assert.deepEqual(dry, { uid: 'staff_anna', dryRun: true, revoked: false });
    assert.deepEqual(calls, [], 'dry run must not revoke');

    const applied = await revokeStaffSession(auth, { username: 'anna', apply: true });
    assert.deepEqual(applied, { uid: 'staff_anna', dryRun: false, revoked: true });
    assert.deepEqual(calls, ['staff_anna']);
  });

  test('refuses to revoke a customer UID through the apply path', async () => {
    const auth = {
      async revokeRefreshTokens() {
        throw new Error('must not be called');
      },
    };
    await assert.rejects(revokeStaffSession(auth, { uid: 'cust_1', apply: true }), /non-staff UID/);
  });
});
