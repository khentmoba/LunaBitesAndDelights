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

test('F6: menu/fee mutations reject unavailable on an Auth blip while reads proceed', async () => {
  const securityMod = require('../lib/util/security');
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  // Fail-closed mutations consult the rate limiter only after the revocation
  // check; stub it so the test stays off Firestore either way.
  securityMod.enforceFixedWindowRateLimit = async () => undefined;
  const orig = authMod.getAuth;
  const origWarn = logger.warn;
  const origError = logger.error;
  logger.warn = () => {};
  logger.error = () => {};
  authMod.getAuth = () => ({
    verifyIdToken: async () => {
      const err = new Error('blip');
      err.code = 'auth/internal-error';
      throw err;
    },
  });
  const blip = { authorization: 'Bearer blip-token' };
  try {
    const { updateMenuOverride, saveCustomMenuItem, deleteCustomMenuItem } = require('../lib/menu/overrides');
    const { updateOrderFees } = require('../lib/orders/fees');
    const staff = { auth: { uid: 'staff_admin', token: { role: 'admin' } }, data: {}, rawRequest: { headers: blip } };
    for (const [name, fn, req] of [
      ['updateMenuOverride', updateMenuOverride, { ...staff, data: { itemId: 'x', outOfStock: true } }],
      ['saveCustomMenuItem', saveCustomMenuItem, { ...staff, data: { name: 'X', price: 1, sectionId: 'drinks' } }],
      ['deleteCustomMenuItem', deleteCustomMenuItem, { ...staff, data: { itemId: 'x' } }],
      ['updateOrderFees', updateOrderFees, { ...staff, data: { orderId: 'ord1', fees: [] } }],
    ]) {
      await assert.rejects(
        () => fn.run(req),
        (err) => err && err.code === 'unavailable',
        `${name} must fail closed during an Auth outage`,
      );
    }
    // PIN rotation is a credential mutation: same posture.
    const { updateStaffPin } = require('../lib/auth/verify_staff');
    await assert.rejects(
      () => updateStaffPin.run({ ...staff, data: { currentPassword: 'x', newPin: '654321' } }),
      (err) => err && err.code === 'unavailable',
      'updateStaffPin must fail closed during an Auth outage',
    );
    // Reads keep the fail-open posture (reaches the handler body, which
    // errors on the fake store — anything but `unavailable` proves the
    // revocation check did not block it).
    const { getActiveOrders } = require('../lib/orders/kds');
    await assert.rejects(
      () => getActiveOrders.run({ ...staff, data: {} }),
      (err) => err && err.code !== 'unavailable',
      'getActiveOrders (read) must not fail closed on an Auth blip',
    );
  } finally {
    authMod.getAuth = orig;
    logger.warn = origWarn;
    logger.error = origError;
    securityMod.enforceFixedWindowRateLimit = origLimiter;
    resetMissingBearerTokenWarning();
  }
});

test('D3: getActiveOrders heartbeat shape short-circuits after the revocation check (zero reads)', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const { getActiveOrders } = require('../lib/orders/kds');
  const origGetFirestore = firestoreMod.getFirestore;
  const orig = authMod.getAuth;
  // A db that explodes on any collection access: the heartbeat shape must
  // return before touching it, while the dashboard shape (limit 10) must
  // still reach the scan (and fail on this db) after passing auth.
  firestoreMod.getFirestore = () => ({
    collection() { throw new Error('must not scan'); },
  });
  authMod.getAuth = () => ({ verifyIdToken: async () => ({ uid: 'staff_admin' }) });
  const asStaff = (data) => ({
    auth: { uid: 'staff_admin', token: { role: 'admin' } },
    rawRequest: { headers: { authorization: 'Bearer seam-token' } },
    data,
  });
  try {
    const heartbeat = await getActiveOrders.run(asStaff({ limit: 1, summaryOnly: true }));
    assert.deepEqual(heartbeat, { success: true, orders: [], scanned: 0, truncated: false });
    await assert.rejects(
      () => getActiveOrders.run(asStaff({ limit: 10, summaryOnly: true })),
      (err) => err && err.code === 'internal',
      'non-heartbeat shapes still scan (and surface the failure)',
    );
    await assert.rejects(
      () => getActiveOrders.run(asStaff({ limit: 1 })),
      (err) => err && err.code === 'internal',
      'limit:1 without summaryOnly is not the heartbeat shape',
    );
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
    authMod.getAuth = orig;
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

test('F6: mutations fail closed on inconclusive revocation checks; reads stay fail-open', async () => {
  const orig = authMod.getAuth;
  const origWarn = logger.warn;
  const origError = logger.error;
  const metricLines = [];
  logger.warn = (...args) => { metricLines.push(args.join(' ')); };
  logger.error = () => {};
  try {
    // Auth blip: default (read) posture proceeds; fail-closed rejects.
    authMod.getAuth = () => ({
      verifyIdToken: async () => {
        const err = new Error('blip');
        err.code = 'auth/internal-error';
        throw err;
      },
    });
    assert.equal(await requireStaffAsync(fakeRequest({ authorization: 'Bearer t' })), 'staff_anna', 'reads proceed on verified claims');
    await assert.rejects(
      () => requireStaffAsync(fakeRequest({ authorization: 'Bearer t' }), { failClosedOnInconclusive: true }),
      (err) => err && err.code === 'unavailable',
    );
    // Missing bearer: same split (mutations reject, reads proceed).
    assert.equal(await requireStaffAsync(fakeRequest()), 'staff_anna');
    await assert.rejects(
      () => requireStaffAsync(fakeRequest(), { failClosedOnInconclusive: true }),
      (err) => err && err.code === 'unavailable',
    );
    // A live token passes fail-closed too.
    authMod.getAuth = () => ({ verifyIdToken: async () => ({ uid: 'staff_anna' }) });
    assert.equal(
      await requireStaffAsync(fakeRequest({ authorization: 'Bearer live' }), { failClosedOnInconclusive: true }),
      'staff_anna',
    );
    // Every inconclusive emitted the structured metric line for fleet-wide
    // log-based alerting (the per-instance threshold alone can stay silent).
    assert.ok(
      metricLines.some((l) => l.includes('REVOCATION_CHECK_INCONCLUSIVE kind=auth-blip')),
      'auth-blip inconclusives emit the structured metric',
    );
    assert.ok(
      metricLines.some((l) => l.includes('REVOCATION_CHECK_INCONCLUSIVE kind=missing-bearer')),
      'missing-bearer inconclusives emit the structured metric',
    );
  } finally {
    authMod.getAuth = orig;
    logger.warn = origWarn;
    logger.error = origError;
    resetMissingBearerTokenWarning();
  }
});

test('M1: every staff mutation/privilege callable fails closed on an Auth blip; reads stay fail-open', async () => {
  // Audit M1 (2026-12-13): several mutation paths previously granted
  // staff privileges on verified claims during an Auth outage. Each
  // listed callable must now reject `unavailable` when the revocation
  // check is inconclusive, while the paired read callables still proceed
  // past the revocation check (they may fail later on the fake store —
  // anything but `unavailable` proves the check did not block them).
  const securityMod = require('../lib/util/security');
  const origLimiter = securityMod.enforceFixedWindowRateLimit;
  securityMod.enforceFixedWindowRateLimit = async () => undefined;
  const orig = authMod.getAuth;
  const origWarn = logger.warn;
  const origError = logger.error;
  logger.warn = () => {};
  logger.error = () => {};
  authMod.getAuth = () => ({
    verifyIdToken: async () => {
      const err = new Error('blip');
      err.code = 'auth/internal-error';
      throw err;
    },
  });
  const blip = { authorization: 'Bearer blip-token' };
  const staff = (data = {}) => ({
    auth: { uid: 'staff_admin', token: { role: 'admin' } },
    data,
    rawRequest: { headers: blip },
  });
  try {
    const cases = [
      ['updateOrderStatus', require('../lib/orders/kds').updateOrderStatus, { orderId: 'ord1', status: 'Ready' }],
      ['updateFeedbackStatus', require('../lib/feedback/notes').updateFeedbackStatus, { noteId: 'n1', status: 'resolved' }],
      ['resolvePaymentException', require('../lib/payments/payment_exceptions').resolvePaymentException, { sessionId: 'cs_1' }],
      ['triggerManualReport', require('../lib/reporting/manual_report').triggerManualReport, {}],
      ['sendOrderNotification', require('../lib/orders/send_notification').sendOrderNotification, { orderDocId: 'ord1' }],
      // Review D1: submitFeedback's only staff privilege is the rate-limit
      // exemption, but it is still a write callable — same fail-closed rule.
      ['submitFeedback', require('../lib/feedback/notes').submitFeedback, { message: 'x' }],
    ];
    for (const [name, fn, data] of cases) {
      await assert.rejects(
        () => fn.run(staff(data)),
        (err) => err && err.code === 'unavailable',
        `${name} must fail closed during an Auth outage`,
      );
    }
    // Mixed-audience privilege paths: a staff claim buys POS PAID + fee
    // privileges (placeOrder/checkout) and proof bypass (verify) — all
    // must fail closed only when the claim is present.
    const { placeOrder } = require('../lib/orders/place_order');
    await assert.rejects(
      () => placeOrder.run(staff({ items: [] })),
      (err) => err && err.code === 'unavailable',
      'placeOrder staff privileges must fail closed during an Auth outage',
    );
    const { createCheckoutSession } = require('../lib/payments/create_checkout');
    await assert.rejects(
      () => createCheckoutSession.run(staff({ orderDocId: 'ord1' })),
      (err) => err && err.code === 'unavailable',
      'createCheckoutSession staff privileges must fail closed during an Auth outage',
    );
    const { verifyCheckoutPayment } = require('../lib/payments/verify_payment');
    await assert.rejects(
      () => verifyCheckoutPayment.run(staff({ orderDocId: 'ord1', checkoutSessionId: 'cs_1' })),
      (err) => err && err.code === 'unavailable',
      'verifyCheckoutPayment staff privileges must fail closed during an Auth outage',
    );
    // Reads keep the fail-open posture: getActiveOrders,
    // getCustomerFeedback and getPaymentExceptions must NOT reject
    // `unavailable` from the revocation check during the same outage.
    const { getActiveOrders } = require('../lib/orders/kds');
    await assert.rejects(
      () => getActiveOrders.run(staff({})),
      (err) => err && err.code !== 'unavailable',
      'getActiveOrders (read) must stay fail-open during an Auth outage',
    );
    const { getCustomerFeedback } = require('../lib/feedback/notes');
    await assert.rejects(
      () => getCustomerFeedback.run(staff({})),
      (err) => err && err.code !== 'unavailable',
      'getCustomerFeedback (read) must stay fail-open during an Auth outage',
    );
    const { getPaymentExceptions } = require('../lib/payments/payment_exceptions');
    await assert.rejects(
      () => getPaymentExceptions.run(staff({})),
      (err) => err && err.code !== 'unavailable',
      'getPaymentExceptions (read) must stay fail-open during an Auth outage',
    );
    // Anonymous customers never reach the revocation check at all:
    // placeOrder without a staff claim proceeds past it (fails later on
    // payload validation, never with the revocation `unavailable`).
    const anon = { data: { items: [] }, rawRequest: { headers: blip } };
    await assert.rejects(
      () => placeOrder.run(anon),
      (err) => err && err.code !== 'unavailable',
      'anonymous placeOrder must not be blocked by the staff revocation check',
    );
  } finally {
    authMod.getAuth = orig;
    logger.warn = origWarn;
    logger.error = origError;
    securityMod.enforceFixedWindowRateLimit = origLimiter;
    resetMissingBearerTokenWarning();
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
