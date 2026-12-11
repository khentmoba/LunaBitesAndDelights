const test = require('node:test');
const assert = require('node:assert/strict');
const authMod = require('firebase-admin/auth');
const { shouldNotifyKitchen } = require('../lib/orders/derived');
const { verifySessionNotRevoked, isTokenExpiredOrInvalidError, isTokenRevokedError } = require('../lib/util/security');

function fakeRequest({ authorization } = {}) {
  return {
    auth: { uid: 'staff_anna', token: { role: 'staff' } },
    rawRequest: { headers: authorization === undefined ? {} : { authorization } },
    data: {},
  };
}

// BUG-4: a GCash order staff-completed while AWAITING_PAYMENT becomes
// KDS-visible again when payment settles; the kitchen alert must not fire
// for already-finished food.
test('BUG-4: shouldNotifyKitchen never alerts for a Completed order', () => {
  const completedPaid = { paymentMethod: 'GCash', paymentStatus: 'PAID', status: 'Completed' };
  assert.strictEqual(
    shouldNotifyKitchen({ paymentMethod: 'GCash', paymentStatus: 'AWAITING_PAYMENT', status: 'Completed' }, completedPaid),
    false,
  );
  // Even a first-visibility Completed snapshot (create raced completion) is silent.
  assert.strictEqual(shouldNotifyKitchen(undefined, completedPaid), false);
  // Active states still alert exactly as before.
  assert.strictEqual(
    shouldNotifyKitchen(undefined, { paymentMethod: 'GCash', paymentStatus: 'PAID', status: 'Pending' }),
    true,
  );
  assert.strictEqual(
    shouldNotifyKitchen(undefined, { paymentMethod: 'Cash', paymentStatus: 'NOT PAID', status: 'Preparing' }),
    true,
  );
});

// BUG-3: a provably-dead token (expired / malformed) fails closed in the
// revocation check; only transient Auth blips keep the warn-and-proceed
// anti-lockout fallback.
test('BUG-3: verifySessionNotRevoked rejects expired tokens but tolerates Auth blips', async () => {
  assert.equal(isTokenExpiredOrInvalidError({ code: 'auth/id-token-expired' }), true);
  assert.equal(isTokenExpiredOrInvalidError({ code: 'auth/argument-error' }), true);
  assert.equal(isTokenExpiredOrInvalidError({ code: 'auth/internal-error' }), false);
  assert.equal(isTokenExpiredOrInvalidError({ code: 'auth/id-token-revoked' }), false);
  assert.equal(isTokenExpiredOrInvalidError(null), false);
  // D2: a disabled account's token must reject like a revoked one.
  assert.equal(isTokenRevokedError({ code: 'auth/user-disabled' }), true);

  const orig = authMod.getAuth;
  try {
    authMod.getAuth = () => ({
      verifyIdToken: async () => {
        const err = new Error('expired');
        err.code = 'auth/id-token-expired';
        throw err;
      },
    });
    await assert.rejects(
      () => verifySessionNotRevoked(fakeRequest({ authorization: 'Bearer expired-token' })),
      (err) => err && err.code === 'unauthenticated',
    );

    authMod.getAuth = () => ({
      verifyIdToken: async () => {
        const err = new Error('bad format');
        err.code = 'auth/argument-error';
        throw err;
      },
    });
    await assert.rejects(
      () => verifySessionNotRevoked(fakeRequest({ authorization: 'Bearer malformed' })),
      (err) => err && err.code === 'unauthenticated',
    );

    authMod.getAuth = () => ({
      verifyIdToken: async () => {
        const err = new Error('disabled');
        err.code = 'auth/user-disabled';
        throw err;
      },
    });
    await assert.rejects(
      () => verifySessionNotRevoked(fakeRequest({ authorization: 'Bearer disabled-token' })),
      (err) => err && err.code === 'permission-denied',
    );

    // Transient blip: still proceeds (anti-lockout), covered by
    // staff_revocation.test.js for internal-error; assert it stays true here.
    authMod.getAuth = () => ({
      verifyIdToken: async () => {
        const err = new Error('blip');
        err.code = 'auth/internal-error';
        throw err;
      },
    });
    await verifySessionNotRevoked(fakeRequest({ authorization: 'Bearer t' }));
  } finally {
    authMod.getAuth = orig;
  }
});
