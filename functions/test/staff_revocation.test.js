const test = require('node:test');
const assert = require('node:assert/strict');
const authMod = require('firebase-admin/auth');
const {
  requireStaffAsync,
  verifySessionNotRevoked,
  isTokenRevokedError,
  extractBearerToken,
  resetMissingBearerTokenWarning,
} = require('../lib/util/security');
const { logger } = require('firebase-functions');

function fakeRequest({ auth, role = 'staff', authorization } = {}) {
  return {
    auth: auth === undefined ? { uid: 'staff_anna', token: { role } } : auth,
    rawRequest: { headers: authorization === undefined ? {} : { authorization } },
    data: {},
  };
}

test('R1: sustained inconclusive revocation checks emit one error line, then reset (both branches)', async () => {
  const orig = authMod.getAuth;
  const origError = logger.error;
  let errorLines = 0;
  logger.error = () => { errorLines++; };
  try {
    authMod.getAuth = () => ({
      verifyIdToken: async () => {
        const err = new Error('blip');
        err.code = 'auth/internal-error';
        throw err;
      },
    });
    resetMissingBearerTokenWarning();
    // Auth-blip branch: 19 inconclusives stay silent, the 20th fires once.
    for (let i = 0; i < 19; i++) await verifySessionNotRevoked(fakeRequest({ authorization: 'Bearer t' }));
    assert.equal(errorLines, 0, 'below threshold: no error line');
    await verifySessionNotRevoked(fakeRequest({ authorization: 'Bearer t' }));
    assert.equal(errorLines, 1, 'threshold reached: one error line');
    // Counter reset after firing: 19 more stay silent.
    for (let i = 0; i < 19; i++) await verifySessionNotRevoked(fakeRequest({ authorization: 'Bearer t' }));
    assert.equal(errorLines, 1, 'counter reset after firing');
    // Missing-bearer branch counts toward the same threshold (D3).
    resetMissingBearerTokenWarning();
    for (let i = 0; i < 20; i++) await verifySessionNotRevoked(fakeRequest());
    assert.equal(errorLines, 2, 'missing-bearer branch also trips the threshold');
  } finally {
    authMod.getAuth = orig;
    logger.error = origError;
    resetMissingBearerTokenWarning();
  }
});

test("requireStaffAsync rejects a revoked token even with a valid staff claim", async () => {
  const orig = authMod.getAuth;
  authMod.getAuth = () => ({
    verifyIdToken: async () => {
      const err = new Error('revoked');
      err.code = 'auth/id-token-revoked';
      throw err;
    },
  });
  try {
    await assert.rejects(
      () => requireStaffAsync(fakeRequest({ authorization: 'Bearer revoked-token' })),
      (err) => err && err.code === 'permission-denied',
    );
  } finally {
    authMod.getAuth = orig;
  }
});

test('requireStaffAsync rejects a token whose user was deleted', async () => {
  const orig = authMod.getAuth;
  authMod.getAuth = () => ({
    verifyIdToken: async () => {
      const err = new Error('no user');
      err.code = 'auth/user-not-found';
      throw err;
    },
  });
  try {
    await assert.rejects(
      () => requireStaffAsync(fakeRequest({ authorization: 'Bearer gone-token' })),
      (err) => err && err.code === 'permission-denied',
    );
  } finally {
    authMod.getAuth = orig;
  }
});

test('requireStaffAsync passes a valid (unrevoked) token through', async () => {
  const orig = authMod.getAuth;
  let checked = null;
  authMod.getAuth = () => ({
    verifyIdToken: async (token, checkRevoked) => {
      checked = { token, checkRevoked };
      return { uid: 'staff_anna' };
    },
  });
  try {
    const uid = await requireStaffAsync(fakeRequest({ authorization: 'Bearer live-token' }));
    assert.equal(uid, 'staff_anna');
    assert.deepEqual(checked, { token: 'live-token', checkRevoked: true });
  } finally {
    authMod.getAuth = orig;
  }
});

test('requireStaffAsync proceeds on verified claims when Auth is inconclusive', async () => {
  const orig = authMod.getAuth;
  authMod.getAuth = () => ({
    verifyIdToken: async () => {
      const err = new Error('blip');
      err.code = 'auth/internal-error';
      throw err;
    },
  });
  try {
    assert.equal(await requireStaffAsync(fakeRequest({ authorization: 'Bearer t' })), 'staff_anna');
  } finally {
    authMod.getAuth = orig;
  }
});

test('requireStaffAsync falls back to claims when no bearer token is present (test seam)', async () => {
  assert.equal(await requireStaffAsync(fakeRequest()), 'staff_anna');
  // Audit L1: the no-token fallback must not be silent in production code —
  // it warns (throttled) so a framework/proxy change that drops the
  // Authorization header surfaces instead of quietly skipping revocation.
  resetMissingBearerTokenWarning();
  const origWarn = logger.warn;
  const warnings = [];
  logger.warn = (...args) => { warnings.push(args.join(' ')); };
  try {
    await requireStaffAsync(fakeRequest());
    await requireStaffAsync(fakeRequest());
  } finally {
    logger.warn = origWarn;
  }
  assert.equal(warnings.filter((w) => w.includes('no bearer token')).length, 1, 'warns once per throttle window');
  resetMissingBearerTokenWarning();
  await assert.rejects(
    () => requireStaffAsync(fakeRequest({ auth: { token: { role: 'staff' } }, authorization: 'Bearer t' })),
    (err) => err && err.code === 'unauthenticated',
  );
  await assert.rejects(
    () => requireStaffAsync(fakeRequest({ role: 'customer', authorization: 'Bearer t' })),
    (err) => err && err.code === 'permission-denied',
  );
});

test('verifySessionNotRevoked rejects a revoked token (mixed-audience callables)', async () => {
  const orig = authMod.getAuth;
  authMod.getAuth = () => ({
    verifyIdToken: async () => {
      const err = new Error('revoked');
      err.code = 'auth/id-token-revoked';
      throw err;
    },
  });
  try {
    await assert.rejects(
      () => verifySessionNotRevoked(fakeRequest({ authorization: 'Bearer revoked-token' })),
      (err) => err && err.code === 'permission-denied',
    );
  } finally {
    authMod.getAuth = orig;
  }
});

test('verifySessionNotRevoked passes a live token and tolerates an inconclusive Auth blip', async () => {
  const orig = authMod.getAuth;
  let checked = null;
  authMod.getAuth = () => ({
    verifyIdToken: async (token, checkRevoked) => {
      checked = { token, checkRevoked };
      return { uid: 'staff_anna' };
    },
  });
  try {
    await verifySessionNotRevoked(fakeRequest({ authorization: 'Bearer live-token' }));
    assert.deepEqual(checked, { token: 'live-token', checkRevoked: true });
  } finally {
    authMod.getAuth = orig;
  }
  authMod.getAuth = () => ({
    verifyIdToken: async () => {
      const err = new Error('blip');
      err.code = 'auth/internal-error';
      throw err;
    },
  });
  try {
    // A non-revocation failure must not lock the shop out: proceeds on the
    // already-verified claims, matching requireStaffAsync's fallback.
    await verifySessionNotRevoked(fakeRequest({ authorization: 'Bearer t' }));
  } finally {
    authMod.getAuth = orig;
  }
});

test('isTokenRevokedError and extractBearerToken helpers', () => {
  assert.equal(isTokenRevokedError({ code: 'auth/id-token-revoked' }), true);
  assert.equal(isTokenRevokedError({ code: 'auth/user-not-found' }), true);
  assert.equal(isTokenRevokedError({ code: 'auth/internal-error' }), false);
  assert.equal(isTokenRevokedError(null), false);
  assert.equal(extractBearerToken(undefined), '');
  assert.equal(extractBearerToken({ headers: {} }), '');
  assert.equal(extractBearerToken({ headers: { authorization: 'Basic abc' } }), '');
  assert.equal(extractBearerToken({ headers: { authorization: 'bearer  abc.def  ' } }), 'abc.def');
  assert.equal(extractBearerToken({ headers: { authorization: ['Bearer arr.1', 'Bearer arr.2'] } }), 'arr.1');
});
