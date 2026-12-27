const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { hashPasswordAsync, verifyPasswordAsync } = require('../lib/util/security');
const { findMatchingPinAccount, fetchAllStaffAccountDocs, pinIndexDocId, pinIndexScanCandidates, pinAccountHashStale, verifyStaff, ensureStaffSeeded, NEW_PIN_RE, legacyPinCutoffActive, isLegacyLengthPin } = require('../lib/auth/verify_staff');
const { isCountableOrder } = require('../lib/util');

describe('staff auth: scrypt PIN and password verification', () => {
  test('hashes and verifies a 4-digit PIN', async () => {
    const staffPin = '8888';
    const staffHash = await hashPasswordAsync(staffPin);
    assert.ok(staffHash.startsWith('scrypt$'), 'Hash should be formatted as scrypt');
    assert.equal(await verifyPasswordAsync(staffPin, staffHash), 'ok');
    assert.equal(await verifyPasswordAsync('0000', staffHash), 'bad');

    const adminPin = '0524';
    const adminHash = await hashPasswordAsync(adminPin);
    assert.equal(await verifyPasswordAsync(adminPin, adminHash), 'ok');
    assert.equal(await verifyPasswordAsync('1234', adminHash), 'bad');
  });

  test('hashes and verifies a staff password', async () => {
    const pw = 'superSecretStaffPass123';
    const hash = await hashPasswordAsync(pw);
    assert.equal(await verifyPasswordAsync(pw, hash), 'ok');
    assert.equal(await verifyPasswordAsync('wrongPassword', hash), 'bad');
  });

  test('timing-safe comparison rejects tampered or mismatched-length hash cleanly', async () => {
    const hash = await hashPasswordAsync('1234');
    const tampered = hash.slice(0, -4) + '0000';
    assert.equal(await verifyPasswordAsync('1234', tampered), 'bad');
    assert.equal(await verifyPasswordAsync('1234', 'scrypt$ab$short'), 'bad');
    assert.equal(await verifyPasswordAsync('1234', 'scrypt$ab$' + 'g'.repeat(64)), 'bad');
    assert.equal(await verifyPasswordAsync('1234', 'too-short-legacy'), 'bad');
  });

  test('async scrypt hashes and verifies without blocking', async () => {
    const hash = await hashPasswordAsync('2468');
    assert.ok(hash.startsWith('scrypt$'));
    assert.equal(await verifyPasswordAsync('2468', hash), 'ok');
    assert.equal(await verifyPasswordAsync('9999', hash), 'bad');
  });

  test('legacy PIN upgrade resets the applied flag per transaction attempt (audit 2026-12-10)', () => {
    // Firestore re-runs the transaction callback on contention. The reset
    // must be the first statement inside the callback, or a lost first
    // attempt leaves applied=true and the caller logs an upgrade that
    // never landed when the retry early-returns on a rotation. Mirrors the
    // D10 pattern in payments/payment_exceptions.ts. Structural pin only:
    // the retry is a Firestore-runtime behavior no unit harness covers here.
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '../src/auth/verify_staff.ts'), 'utf8');
    assert.match(src, /let applied = false;\s*await db\.runTransaction\(async \(tx\) => \{\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*applied = false;/);
  });

  test('isCountableOrder excludes cancelled and unpaid/failed GCash orders', () => {
    assert.equal(isCountableOrder({ status: 'Pending', paymentMethod: 'Cash', paymentStatus: 'NOT PAID' }), true);
    assert.equal(isCountableOrder({ status: 'Completed', paymentMethod: 'GCash', paymentStatus: 'PAID' }), true);
    assert.equal(isCountableOrder({ status: 'Cancelled', paymentMethod: 'Cash', paymentStatus: 'NOT PAID' }), false);
    assert.equal(isCountableOrder({ status: 'Pending', paymentMethod: 'GCash', paymentStatus: 'AWAITING_PAYMENT' }), false);
    assert.equal(isCountableOrder({ status: 'Pending', paymentMethod: 'GCash', paymentStatus: 'PAYMENT_FAILED' }), false);
  });

  test('pinAccountHashStale detects a rotated hash behind a cached scan match (REL-3)', async () => {
    const cached = { pinHash: 'old-hash', role: 'staff' };
    const docRefFor = (stored) => ({
      get: async () => ({
        exists: stored !== null,
        data: () => (stored === null ? undefined : stored),
      }),
    });
    // Hash rotated on another instance during the scan-cache TTL window.
    assert.equal((await pinAccountHashStale({ docRef: docRefFor({ pinHash: 'new-hash' }), data: cached })).stale, true);
    // Unchanged hash: not stale, and the fresh data (current role) is returned
    // so token minting never uses the cached snapshot's stale role (D4).
    const fresh = await pinAccountHashStale({ docRef: docRefFor({ pinHash: 'old-hash', role: 'admin' }), data: cached });
    assert.equal(fresh.stale, false);
    assert.equal(fresh.data.role, 'admin');
    // Account deleted outright: also stale.
    assert.equal((await pinAccountHashStale({ docRef: docRefFor(null), data: cached })).stale, true);
  });

  test('findMatchingPinAccount verifies candidate accounts in parallel batches', async () => {
    const hashA = await hashPasswordAsync('1111');
    const hashB = await hashPasswordAsync('2222');
    const entries = [
      { id: 'no-pin', pinHash: null, payload: 'no-pin' },
      { id: 'staff1', pinHash: hashA, payload: 'staff1' },
      { id: 'admin', pinHash: hashB, payload: 'admin' },
    ];
    let inFlight = 0;
    let peak = 0;
    const trackedVerify = async (pin, hash) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        return await verifyPasswordAsync(pin, hash);
      } finally {
        inFlight -= 1;
      }
    };
    const match = await findMatchingPinAccount('2222', entries, trackedVerify, 4);
    assert.equal(match?.entry.id, 'admin');
    assert.equal(match?.result, 'ok');
    assert.ok(peak >= 2, `expected parallel verification, peak concurrency was ${peak}`);

    const miss = await findMatchingPinAccount('9999', entries, verifyPasswordAsync, 4);
    assert.equal(miss, null);
  });

  test('pinIndexScanCandidates narrows by fingerprint: wrong PIN on a populated collection yields no scan', () => {
    const doc = (id, pinFingerprint) => ({
      id,
      ref: { id },
      data: () => ({ pinHash: 'scrypt$x$y', pinFingerprint }),
    });
    const fpA = pinIndexDocId('1111');
    const fpB = pinIndexDocId('2222');
    const docs = [doc('staff1', fpA), doc('admin', fpB)];

    // Populated multi-account collection + wrong PIN: nobody's fingerprint
    // matches the attempt, so the caller takes the dummy-verify path and
    // never scans scrypts.
    assert.deepEqual(pinIndexScanCandidates(docs, pinIndexDocId('9999'), pinIndexDocId('9999')), []);

    // Populated + correct PIN whose index doc is missing: exactly the
    // owning account is a candidate, so the heal path still finds it.
    const heal = pinIndexScanCandidates(docs, fpB, fpB);
    assert.deepEqual(heal.map((e) => e.id), ['admin']);

    // A never-fingerprinted account cannot be narrowed away.
    const mixed = pinIndexScanCandidates([doc('staff1', fpA), doc('newhire', undefined)], pinIndexDocId('9999'), pinIndexDocId('9999'));
    assert.deepEqual(mixed.map((e) => e.id), ['newhire']);

    // Legacy fingerprint still matches during pepper transition.
    const legacy = pinIndexScanCandidates(docs, pinIndexDocId('1111', 'pepper'), fpA);
    assert.deepEqual(legacy.map((e) => e.id), ['staff1']);
  });

  test('H3/L3: legacy PIN cutoff is env-gated and the scan-cache bypass refetches fresh docs', async () => {
    // Unset cutoff: legacy PINs still accepted (owner-timed state).
    assert.equal(legacyPinCutoffActive(new Date('2027-01-01T00:00:00Z'), {}), false);
    assert.equal(legacyPinCutoffActive(new Date('2027-01-01T00:00:00Z'), { LUNA_LEGACY_PIN_CUTOFF: 'not-a-date' }), false);
    assert.equal(legacyPinCutoffActive(new Date('2026-12-31T15:59:00Z'), { LUNA_LEGACY_PIN_CUTOFF: '2027-01-01' }), false, 'before the PHT cutoff date');
    assert.equal(legacyPinCutoffActive(new Date('2027-01-01T00:00:00+08:00'), { LUNA_LEGACY_PIN_CUTOFF: '2027-01-01' }), true, 'at/after the PHT cutoff date');
    assert.equal(isLegacyLengthPin('1234'), true);
    assert.equal(isLegacyLengthPin('123456'), false);

    // L3 structural pin: an empty candidate set from the cached scan must
    // trigger one uncached refetch before failing (a never-indexed account
    // provisioned out-of-band would otherwise false-reject for the TTL).
    const fs = require('node:fs');
    const path = require('node:path');
    const src = fs.readFileSync(path.join(__dirname, '../src/auth/verify_staff.ts'), 'utf8');
    assert.match(src, /L3: an empty candidate set from a \*cached\* scan/, 'the bypass is documented at the call site');
    assert.match(src, /const freshDocs = await fetchAllStaffAccountDocs\(db, \['pinHash', 'username', 'role', 'pinFingerprint'\]\);/, 'empty-candidate miss refetches bypassing the scan cache');
    assert.match(src, /isLegacyPin: isLegacyLengthPin\(pin\)/, 'PIN success flags legacy-length PINs for the client prompt');
  });

  test('resetStaffCredentials hashes password and PIN and writes staff_accounts doc', async () => {
    const { resetStaffCredentials } = require('../scripts/reset-staff-credentials');
    let written = null;
    const fakeDb = {
      collection(name) {
        assert.equal(name, 'staff_accounts');
        const query = {
          select() {
            return query;
          },
          orderBy() {
            return query;
          },
          startAfter() {
            return query;
          },
          limit() {
            return query;
          },
          // No other accounts yet, so the duplicate-PIN check finds nothing.
          async get() {
            return { docs: [], empty: true };
          },
        };
        return {
          ...query,
          doc(id) {
            return {
              async set(data, opts) {
                written = { id, data, opts };
              },
            };
          },
        };
      },
    };

    const res = await resetStaffCredentials(fakeDb, {
      username: ' Admin ',
      role: 'admin',
      password: 'NewStrongPassword1',
      pin: '123456',
    });
    assert.deepEqual(res, {
      username: 'admin',
      role: 'admin',
      passwordUpdated: true,
      pinUpdated: true,
    });
    assert.equal(written.id, 'admin');
    assert.deepEqual(written.opts, { merge: true });
    assert.equal(await verifyPasswordAsync('NewStrongPassword1', written.data.passwordHash), 'ok');
    assert.equal(await verifyPasswordAsync('123456', written.data.pinHash), 'ok');
    await assert.rejects(
      resetStaffCredentials(fakeDb, { username: 'a', pin: '1234' }),
      /Invalid --username/,
    );
    await assert.rejects(
      resetStaffCredentials(fakeDb, { username: 'admin', pin: '12' }),
      /Invalid PIN/,
    );
  });

  test('rejects malformed or non-64-hex scrypt hashes', async () => {
    const oddHex = `scrypt$abcd$${'a'.repeat(65)}`;
    const shortHex = `scrypt$abcd$${'a'.repeat(32)}`;
    assert.equal(await verifyPasswordAsync('secret', oddHex), 'bad');
    assert.equal(await verifyPasswordAsync('secret', shortHex), 'bad');
  });

  test('isValidPasswordInput caps password length to prevent scrypt DoS', () => {
    const { isValidPasswordInput, MAX_PASSWORD_LENGTH } = require('../lib/auth/verify_staff');
    assert.equal(isValidPasswordInput('validPass123'), true);
    assert.equal(isValidPasswordInput('a'.repeat(MAX_PASSWORD_LENGTH)), true);
    assert.equal(isValidPasswordInput('a'.repeat(MAX_PASSWORD_LENGTH + 1)), false);
    assert.equal(isValidPasswordInput(''), false);
    assert.equal(isValidPasswordInput(null), false);
    assert.equal(isValidPasswordInput(12345), false);
  });

  test('parseCurrentPassword preserves leading/trailing whitespace and rejects invalid inputs', () => {
    const { parseCurrentPassword, MAX_PASSWORD_LENGTH } = require('../lib/auth/verify_staff');
    assert.equal(parseCurrentPassword('  spaced pass  '), '  spaced pass  ');
    assert.throws(() => parseCurrentPassword(''), /Missing or invalid currentPassword/);
    assert.throws(() => parseCurrentPassword('a'.repeat(MAX_PASSWORD_LENGTH + 1)), /Missing or invalid currentPassword/);
    assert.throws(() => parseCurrentPassword(null), /Missing or invalid currentPassword/);
  });

  test('staffAuthUid derives the Firebase Auth UID from the staff_accounts doc id', () => {
    const { staffAuthUid } = require('../lib/auth/verify_staff');
    assert.equal(staffAuthUid('admin'), 'staff_admin');
    assert.equal(staffAuthUid('staff1'), 'staff_staff1');
  });

  test('staffDocIdFromUid validates prefix and document id format', () => {
    const { staffDocIdFromUid } = require('../lib/auth/verify_staff');
    assert.equal(staffDocIdFromUid('staff_admin'), 'admin');
    assert.equal(staffDocIdFromUid('staff_cook.1-a'), 'cook.1-a');
    for (const bad of ['', 'admin', 'staff_', 'staff_a', 'staff_../other', 'staff_a/b', 'staff_has space']) {
      assert.throws(() => staffDocIdFromUid(bad), /Invalid staff account/, `expected rejection for ${JSON.stringify(bad)}`);
    }
  });

  test('verifyStaff refunds its own slot and enforces the per-username password failure budget across rotating IPs', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const { verifyStaff } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    const adminHash = await hashPasswordAsync('correct-password');
    store.set('staff_accounts/admin', { username: 'admin', role: 'admin', passwordHash: adminHash });

    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      return {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() {
          store.delete(key);
        },
      };
    };
    const fakeDb = {
      collection(name) {
        return {
          doc: (id) => docRef(name, id),
          limit: () => ({
            async get() {
              const hasStaff = [...store.keys()].some((k) => k.startsWith(`${name}/`));
              return { empty: !hasStaff };
            },
          }),
        };
      },
      async runTransaction(fn) {
        const tx = {
          get: (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
        };
        return fn(tx);
      },
    };

    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-custom-token' });
    try {
      // A few failures followed by a proven valid login must clear the per-account budget.
      for (let i = 1; i <= 3; i++) {
        const res = await verifyStaff.run({
          data: { username: 'admin', password: `wrong-pre-${i}` },
          rawRequest: { headers: { 'x-forwarded-for': `198.51.100.${i}` } },
        });
        assert.equal(res.success, false);
      }
      const userBudgetEntry = [...store.entries()].find(([k, v]) => k.startsWith('rate_limits/') && v?.count === 3);
      assert.ok(userBudgetEntry, 'expected per-account failure budget doc with count 3');
      const okRes = await verifyStaff.run({
        data: { username: 'admin', password: 'correct-password' },
        rawRequest: { headers: { 'x-forwarded-for': '198.51.100.99' } },
      });
      assert.equal(okRes.success, true);
      const released = store.get(userBudgetEntry[0]);
      assert.equal(released?.count, 3, 'successful login refunds its own slot and leaves prior failures');

      // The remaining 97 slots must exhaust the per-account budget (100/15min
      // across IPs; the per-IP+user 5-fail lockout is avoided by rotating IPs).
      for (let i = 1; i <= 97; i++) {
        const res = await verifyStaff.run({
          data: { username: 'admin', password: `wrong-${i}` },
          rawRequest: { headers: { 'x-forwarded-for': `203.0.113.${i}` } },
        });
        assert.equal(res.success, false);
      }
      await assert.rejects(
        verifyStaff.run({
          data: { username: 'admin', password: 'correct-password' },
          rawRequest: { headers: { 'x-forwarded-for': '203.0.113.200' } },
        }),
        /Too many failed login attempts for this account/,
      );
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('unknown username and wrong password fail identically through the dummy scrypt path', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const { verifyStaff } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    store.set('staff_accounts/admin', {
      username: 'admin',
      role: 'admin',
      passwordHash: await hashPasswordAsync('correct-password'),
    });
    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      return {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() { store.delete(key); },
      };
    };
    const fakeDb = {
      collection(name) {
        return {
          doc: (id) => docRef(name, id),
          limit: () => ({
            async get() {
              const hasStaff = [...store.keys()].some((k) => k.startsWith(`${name}/`));
              return { empty: !hasStaff };
            },
          }),
        };
      },
      async runTransaction(fn) {
        return fn({
          get: (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
        });
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-custom-token' });
    try {
      const unknown = await verifyStaff.run({
        data: { username: 'ghost-user', password: 'wrong-password' },
        rawRequest: { headers: { 'x-forwarded-for': '198.51.100.200' } },
      });
      const wrong = await verifyStaff.run({
        data: { username: 'admin', password: 'wrong-password' },
        rawRequest: { headers: { 'x-forwarded-for': '198.51.100.201' } },
      });
      assert.equal(unknown.success, false);
      assert.deepEqual(unknown, wrong, 'unknown user takes the same dummy-scrypt failure path as a bad password');
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('verifyStaff password login refunds the reserved slot when the staff read throws', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const { verifyStaff } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    store.set('staff_accounts/admin', { username: 'admin', role: 'admin', passwordHash: await hashPasswordAsync('correct-password') });
    let failStaffRead = true;
    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      return {
        id,
        async get() {
          if (failStaffRead && key === 'staff_accounts/admin') throw Object.assign(new Error('unavailable'), { code: 14 });
          const data = store.get(key);
          return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() { store.delete(key); },
      };
    };
    const fakeDb = {
      collection(name) {
        return {
          doc: (id) => docRef(name, id),
          limit: () => ({
            async get() {
              const hasStaff = [...store.keys()].some((k) => k.startsWith(`${name}/`));
              return { empty: !hasStaff };
            },
          }),
        };
      },
      async runTransaction(fn) {
        return fn({
          get: (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
        });
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-custom-token' });
    try {
      await assert.rejects(
        verifyStaff.run({
          data: { username: 'admin', password: 'correct-password' },
          rawRequest: { headers: { 'x-forwarded-for': '198.51.100.42' } },
        }),
        /unavailable/,
      );
      const pwBudget = [...store.entries()].filter(([, v]) => v && typeof v.count === 'number' && typeof v.windowStart === 'number');
      // The throw consumed exactly one reserved slot; the uncapped refund must
      // bring it back below 1 (deleted at count<=1, or decremented). The IP
      // window counter may legitimately hold count 1.
      assert.ok(pwBudget.every(([, v]) => v.count < 1) || pwBudget.length <= 1, 'infrastructure throw must not burn the per-account failure slot');
      failStaffRead = false;
      const ok = await verifyStaff.run({
        data: { username: 'admin', password: 'correct-password' },
        rawRequest: { headers: { 'x-forwarded-for': '198.51.100.43' } },
      });
      assert.equal(ok.success, true);
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('a login_attempts write failure does not mask the generic auth failure (2026-12-12 audit)', async () => {
    // recordLoginFailure is best-effort bookkeeping AFTER the verdict: a
    // Firestore blip writing login_attempts must return the generic
    // bad-credential result (PIN path also must not refund the reserved
    // global slot via verifyPinLogin's throw path), never a 500.
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const { verifyStaff } = require('../lib/auth/verify_staff');
    // GENERIC_FAIL / GENERIC_PIN_FAIL are module-private; pin the literals
    // (this also locks the user-facing copy).
    const GENERIC_FAIL = 'Invalid username or password';
    const GENERIC_PIN_FAIL = 'Invalid PIN. Please try again.';
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    store.set('staff_accounts/admin', {
      username: 'admin',
      role: 'admin',
      passwordHash: await hashPasswordAsync('correct-password'),
      pinHash: await hashPasswordAsync('1234'),
    });
    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      return {
        id,
        _col: col,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() { store.delete(key); },
      };
    };
    const fakeDb = {
      collection(name) {
        return {
          doc: (id) => docRef(name, id),
          limit: () => ({
            async get() {
              return { empty: ![...store.keys()].some((k) => k.startsWith(`${name}/`)) };
            },
          }),
          // fetchAllStaffAccountDocs (PIN scan fallback): one page with the
          // stored accounts, then exhausted. Docs carry the fields the scan
          // reads (id/ref/data) so verifyPinLoginReserved can match or miss.
          select() {
            const self = this;
            void self;
            return {
              orderBy() {
                return {
                  limit(n) {
                    return {
                      async get() {
                        const prefix = `${name}/`;
                        const ids = [...store.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
                        const docs = ids.slice(0, n).map((id) => ({
                          id,
                          ref: docRef(name, id),
                          data: () => ({ ...store.get(`${prefix}${id}`) }),
                        }));
                        return { empty: ids.length === 0, docs };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },
      async runTransaction(fn) {
        let touchedLoginAttempts = false;
        return fn({
          get: async (ref) => {
            if (ref._col === 'login_attempts') touchedLoginAttempts = true;
            return ref.get();
          },
          set: (ref, payload, opts) => {
            if (ref._col === 'login_attempts') touchedLoginAttempts = true;
            ref.set(payload, opts);
          },
          delete: (ref) => { ref.delete(); },
          update: (ref, payload) => { ref.update(payload); },
        }).then((result) => {
          if (touchedLoginAttempts) throw Object.assign(new Error('unavailable'), { code: 'unavailable' });
          return result;
        });
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-custom-token' });
    try {
      const pwRes = await verifyStaff.run({
        data: { username: 'admin', password: 'wrong-password' },
        rawRequest: { headers: { 'x-forwarded-for': '198.51.100.77' } },
      });
      assert.deepEqual(pwRes, { success: false, message: GENERIC_FAIL });
      const pinRes = await verifyStaff.run({
        data: { pin: '9999' },
        rawRequest: { headers: { 'x-forwarded-for': '198.51.100.78' } },
      });
      assert.deepEqual(pinRes, { success: false, message: GENERIC_PIN_FAIL });
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('updateStaffPin: a login_attempts write failure does not mask the decided verdict (review round 1, D2)', async () => {
    // Same class as the login paths, in updateStaffPin: recordLoginFailure
    // bookkeeping must not turn permission-denied (bad current password)
    // into a 500. fakeDb rejects only transactions touching login_attempts.
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const origGetAuth = authMod.getAuth;
    authMod.getAuth = () => ({ verifyIdToken: async () => ({ uid: 'staff_admin' }) });
    const { updateStaffPin } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const store = new Map();
    store.set('staff_accounts/admin', {
      username: 'admin',
      role: 'admin',
      passwordHash: await hashPasswordAsync('correct-password'),
      pinHash: await hashPasswordAsync('1234'),
    });
    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      return {
        id,
        _col: col,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() { store.delete(key); },
      };
    };
    const fakeDb = {
      collection(name) {
        return {
          doc: (id) => docRef(name, id),
          select: () => {
            const q = {
              orderBy: () => q,
              limit: () => q,
              startAfter: () => q,
              async get() {
                const docs = [...store.entries()]
                  .filter(([k]) => k.startsWith(`${name}/`))
                  .map(([k, v]) => ({ id: k.slice(name.length + 1), data: () => ({ ...v }) }));
                return { docs, empty: docs.length === 0 };
              },
            };
            return q;
          },
        };
      },
      async runTransaction(fn) {
        let touchedLoginAttempts = false;
        const result = await fn({
          get: async (ref) => { if (ref._col === 'login_attempts') touchedLoginAttempts = true; return ref.get(); },
          set: (ref, payload, opts) => { if (ref._col === 'login_attempts') touchedLoginAttempts = true; ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
          update: (ref, payload) => { ref.update(payload); },
        });
        if (touchedLoginAttempts) throw Object.assign(new Error('unavailable'), { code: 'unavailable' });
        return result;
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    try {
      await assert.rejects(
        updateStaffPin.run({
          auth: { uid: 'staff_admin', token: { role: 'admin' } },
          rawRequest: { headers: { authorization: 'Bearer seam-token' } },
          data: { currentPassword: 'wrong-password', newPin: '567890' },
        }),
        // Audit L4: wrong current password is the structured
        // `failed-precondition` code (the client matches by code, not prose).
        (err) => err && err.code === 'failed-precondition' && err.message === 'Invalid current password',
        'bad current password must surface failed-precondition, not a 500 from the bookkeeping write',
      );
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('nextLoginFailureState resets expired lockouts instead of re-locking on a single miss', () => {
    const { nextLoginFailureState } = require('../lib/util/security');
    const now = 1_700_000_000_000;

    const first = nextLoginFailureState(undefined, now);
    assert.equal(first.fails, 1);
    assert.equal(first.reset, false);
    assert.equal(first.lockedUntil, undefined);

    const fifth = nextLoginFailureState({ fails: 4 }, now);
    assert.equal(fifth.fails, 5);
    assert.equal(fifth.reset, false);
    assert.ok(fifth.lockedUntil instanceof Date && fifth.lockedUntil.getTime() > now);

    const expired = nextLoginFailureState(
      { fails: 5, lockedUntil: { toDate: () => new Date(now - 1_000) } },
      now,
    );
    assert.equal(expired.fails, 1);
    assert.equal(expired.reset, true);
    assert.equal(expired.lockedUntil, undefined);

    const active = nextLoginFailureState(
      { fails: 5, lockedUntil: new Date(now + 60_000) },
      now,
    );
    assert.equal(active.fails, 6);
    assert.equal(active.reset, false);
    assert.ok(active.lockedUntil instanceof Date && active.lockedUntil.getTime() > now);
  });

  test('updateStaffPin enforces an atomic fixed-window rate limit per staff UID', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    // updateStaffPin fails closed on an inconclusive revocation check (F6);
    // the `.run()` seam must carry a bearer + stubbed live verify like prod.
    const origGetAuth = authMod.getAuth;
    authMod.getAuth = () => ({ verifyIdToken: async () => ({ uid: 'staff_admin' }) });
    const { updateStaffPin } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const store = new Map();
    const adminPwHash = await hashPasswordAsync('correct-password');
    const adminPinHash = await hashPasswordAsync('1234');
    store.set('staff_accounts/admin', { username: 'admin', role: 'admin', passwordHash: adminPwHash, pinHash: adminPinHash });

    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      return {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() {
          store.delete(key);
        },
      };
    };
    const fakeDb = {
      collection(name) {
        return {
          doc: (id) => docRef(name, id),
          select: () => {
            const q = {
              orderBy: () => q,
              limit: () => q,
              startAfter: () => q,
              async get() {
                const docs = [...store.entries()]
                  .filter(([k]) => k.startsWith(`${name}/`))
                  .map(([k, v]) => ({ id: k.slice(name.length + 1), data: () => ({ ...v }) }));
                return { docs, empty: docs.length === 0 };
              },
            };
            return q;
          },
        };
      },
      async runTransaction(fn) {
        return fn({
          get: (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
        });
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    const asAdmin = (data) => updateStaffPin.run({
      auth: { uid: 'staff_admin', token: { role: 'admin' } },
      rawRequest: { headers: { authorization: 'Bearer seam-token' } },
      data,
    });
    try {
      for (let i = 0; i < 10; i++) {
        const res = await asAdmin({ currentPassword: 'correct-password', newPin: String(200000 + i) });
        assert.equal(res.success, true);
      }
      await assert.rejects(
        asAdmin({ currentPassword: 'correct-password', newPin: '999999' }),
        /Too many PIN update attempts/,
      );
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('updateStaffPin rejects 4-digit PINs but accepts 6-8 digits; login still takes legacy 4-digit PINs', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    // F6 seam: updateStaffPin fails closed without a live revocation check.
    const origGetAuth = authMod.getAuth;
    authMod.getAuth = () => ({ verifyIdToken: async () => ({ uid: 'staff_admin' }) });
    const { updateStaffPin } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const store = new Map();
    const adminPwHash = await hashPasswordAsync('correct-password');
    const adminPinHash = await hashPasswordAsync('1234');
    store.set('staff_accounts/admin', { username: 'admin', role: 'admin', passwordHash: adminPwHash, pinHash: adminPinHash });

    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      return {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() {
          store.delete(key);
        },
      };
    };
    const fakeDb = {
      collection(name) {
        return {
          doc: (id) => docRef(name, id),
          select: () => {
            const q = {
              orderBy: () => q,
              limit: () => q,
              startAfter: () => q,
              async get() {
                const docs = [...store.entries()]
                  .filter(([k]) => k.startsWith(`${name}/`))
                  .map(([k, v]) => ({ id: k.slice(name.length + 1), data: () => ({ ...v }) }));
                return { docs, empty: docs.length === 0 };
              },
            };
            return q;
          },
        };
      },
      async runTransaction(fn) {
        return fn({
          get: (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
        });
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    const asAdmin = (data) => updateStaffPin.run({
      auth: { uid: 'staff_admin', token: { role: 'admin' } },
      rawRequest: { headers: { authorization: 'Bearer seam-token' } },
      data,
    });
    try {
      // 4- and 5-digit new PINs are refused before any password check.
      for (const newPin of ['1234', '12345', 'abcdef', '123456789']) {
        await assert.rejects(
          asAdmin({ currentPassword: 'correct-password', newPin }),
          (err) => err.code === 'invalid-argument' && /PIN must be between 6 and 8 digits/.test(err.message),
        );
      }
      // 6- and 8-digit new PINs are accepted.
      for (const newPin of ['654321', '87654321']) {
        const res = await asAdmin({ currentPassword: 'correct-password', newPin });
        assert.equal(res.success, true);
      }
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('NEW_PIN_RE requires 6-8 digits for new PINs (reset script shares this)', () => {
    assert.equal(NEW_PIN_RE.test('1234'), false);
    assert.equal(NEW_PIN_RE.test('12345'), false);
    assert.equal(NEW_PIN_RE.test('123456'), true);
    assert.equal(NEW_PIN_RE.test('12345678'), true);
    assert.equal(NEW_PIN_RE.test('123456789'), false);
    assert.equal(NEW_PIN_RE.test('12a456'), false);
  });

  test('verifyStaff PIN login still accepts a legacy 4-digit PIN (login unchanged)', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    store.set('staff_accounts/admin', {
      username: 'admin',
      role: 'admin',
      passwordHash: await hashPasswordAsync('correct-password'),
      pinHash: await hashPasswordAsync('1234'),
    });

    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      const ref = {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, id, ref, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() {
          store.delete(key);
        },
      };
      return ref;
    };
    const queryFor = (name) => {
      const q = {
        select: () => q,
        orderBy: () => q,
        limit: () => q,
        startAfter: () => q,
        where: () => q,
        async get() {
          const docs = [...store.entries()]
            .filter(([k]) => k.startsWith(`${name}/`))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => {
              const id = k.slice(name.length + 1);
              const ref = docRef(name, id);
              return { id, ref, exists: true, data: () => ({ ...v }) };
            });
          return { docs, empty: docs.length === 0, size: docs.length };
        },
      };
      return q;
    };
    const fakeDb = {
      collection(name) {
        return {
          doc: (id) => docRef(name, id),
          ...queryFor(name),
          limit: () => queryFor(name),
        };
      },
      batch() {
        return { create() {}, set() {}, delete() {}, async commit() {} };
      },
      async runTransaction(fn) {
        return fn({
          get: async (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
          update: (ref, payload) => { ref.update(payload); },
        });
      },
    };
    const asPinLogin = (pin) => verifyStaff.run({
      rawRequest: { headers: {} },
      data: { pin },
    });
    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-token' });
    try {
      const res = await asPinLogin('1234');
      assert.equal(res.success, true);
      assert.equal(res.username, 'admin');
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('verifyStaff scan-path PIN login re-verifies against a fresh read after a PIN change', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const { verifyStaff, invalidateStaffScanCache } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    const oldPinHash = await hashPasswordAsync('1234');
    const newPinHash = await hashPasswordAsync('5678');
    store.set('staff_accounts/admin', {
      username: 'admin',
      role: 'admin',
      passwordHash: await hashPasswordAsync('correct-password'),
      pinHash: oldPinHash,
    });
    // Warm the scan cache with the old PIN hash, then change the PIN
    // underneath it (simulating another instance).
    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      const ref = {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, id, ref, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() { store.delete(key); },
      };
      return ref;
    };
    const queryFor = (name) => {
      const q = {
        select: () => q,
        orderBy: () => q,
        limit: () => q,
        startAfter: () => q,
        where: () => q,
        async get() {
          const docs = [...store.entries()]
            .filter(([k]) => k.startsWith(`${name}/`))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => {
              const id = k.slice(name.length + 1);
              const ref = docRef(name, id);
              return { id, ref, exists: true, data: () => ({ ...v }) };
            });
          return { docs, empty: docs.length === 0, size: docs.length };
        },
      };
      return q;
    };
    const fakeDb = {
      collection(name) {
        return {
          doc: (id) => docRef(name, id),
          ...queryFor(name),
          limit: () => queryFor(name),
        };
      },
      async runTransaction(fn) {
        return fn({
          get: async (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
          update: (ref, payload) => { ref.update(payload); },
        });
      },
    };
    const asPinLogin = (pin) => verifyStaff.run({ rawRequest: { headers: {} }, data: { pin } });
    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-token' });
    try {
      invalidateStaffScanCache(fakeDb);
      // The warm-up below logs in with no client IP: it must not be
      // throttled by the shared no-IP lockout bucket (covered separately).
      // Warm the cache with the old hash via a successful (wrong-PIN) miss path:
      // a wrong PIN populates the cached scan. Then flip the hash.
      const warm = await asPinLogin('9999');
      assert.equal(warm.success, false);
      store.set('staff_accounts/admin', { ...store.get('staff_accounts/admin'), pinHash: newPinHash });
      // Old PIN must now fail even though the warm cache still holds its hash.
      const stale = await asPinLogin('1234');
      assert.equal(stale.success, false, 'stale-scan old PIN must not authenticate after a fresh re-verify');
      invalidateStaffScanCache(fakeDb);
      const fresh = await asPinLogin('5678');
      assert.equal(fresh.success, true);
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('verifyStaff PIN login without a derivable client IP is not locked out shop-wide by the shared bucket', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const { verifyStaff, invalidateStaffScanCache } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    store.set('staff_accounts/admin', {
      username: 'admin',
      role: 'admin',
      passwordHash: await hashPasswordAsync('correct-password'),
      pinHash: await hashPasswordAsync('1234'),
    });
    // Firestore coerces Date -> Timestamp on write and Timestamp -> Date on
    // read; the fake must do the same for `lockedUntil`, or checkRateLimit's
    // `lockedUntil?.toDate?.()` probe misses the lock and clears it.
    const { Timestamp } = require('firebase-admin/firestore');
    const coerce = (payload) => Object.fromEntries(Object.entries(payload).map(([k, v]) => [
      k,
      v instanceof Date ? Timestamp.fromDate(v) : v,
    ]));
    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      const ref = {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, id, ref, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...coerce(payload) });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...coerce(payload) });
        },
        async delete() { store.delete(key); },
      };
      return ref;
    };
    const queryFor = (name) => {
      const q = {
        select: () => q,
        orderBy: () => q,
        limit: () => q,
        startAfter: () => q,
        where: () => q,
        async get() {
          const docs = [...store.entries()]
            .filter(([k]) => k.startsWith(`${name}/`))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => {
              const id = k.slice(name.length + 1);
              const ref = docRef(name, id);
              return { id, ref, exists: true, data: () => ({ ...v }) };
            });
          return { docs, empty: docs.length === 0, size: docs.length };
        },
      };
      return q;
    };
    const fakeDb = {
      collection(name) {
        return { doc: (id) => docRef(name, id), ...queryFor(name), limit: () => queryFor(name) };
      },
      async runTransaction(fn) {
        return fn({
          get: async (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
          update: (ref, payload) => { ref.update(payload); },
        });
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-token' });
    const noIp = (pin) => verifyStaff.run({ rawRequest: { headers: {} }, data: { pin } });
    const withIp = (pin) => verifyStaff.run({
      rawRequest: { headers: { 'x-forwarded-for': '198.51.100.7' } },
      data: { pin },
    });
    try {
      invalidateStaffScanCache(fakeDb);
      // Five failed PINs with no derivable client IP must not engage the
      // shop-wide shared lockout bucket: the 6th call still reaches PIN
      // verification (success, not resource-exhausted). The global
      // attempt/fail budgets (120/20 per 15min) still bound guessing.
      for (let i = 0; i < 5; i++) {
        const bad = await noIp('9999');
        assert.equal(bad.success, false, `no-IP bad PIN #${i + 1} must reach verification, not a lockout`);
      }
      const ok = await noIp('1234');
      assert.equal(ok.success, true, 'correct PIN still signs in after 5 no-IP failures');
      assert.equal(
        [...store.keys()].some((k) => k.startsWith('login_attempts/')),
        false,
        'no-IP failures must not write any login_attempts lockout bucket',
      );

      // With an IP present the per-IP 5-failure lockout still engages.
      for (let i = 0; i < 5; i++) {
        const bad = await withIp('9999');
        assert.equal(bad.success, false);
      }
      await assert.rejects(
        withIp('1234'),
        (err) => err?.code === 'resource-exhausted',
        'per-IP lockout must still engage when an IP is derivable',
      );
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('verifyStaff password login without a derivable client IP is not locked out shop-wide by the shared bucket', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const { verifyStaff, invalidateStaffScanCache } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    store.set('staff_accounts/admin', {
      username: 'admin',
      role: 'admin',
      passwordHash: await hashPasswordAsync('correct-password'),
      pinHash: await hashPasswordAsync('1234'),
    });
    // Same Date<->Timestamp coercion the PIN test above needs: checkRateLimit
    // probes lockedUntil?.toDate?.(), so the fake must store Timestamps.
    const { Timestamp } = require('firebase-admin/firestore');
    const coerce = (payload) => Object.fromEntries(Object.entries(payload).map(([k, v]) => [
      k,
      v instanceof Date ? Timestamp.fromDate(v) : v,
    ]));
    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      const ref = {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, id, ref, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...coerce(payload) });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...coerce(payload) });
        },
        async delete() { store.delete(key); },
      };
      return ref;
    };
    const queryFor = (name) => {
      const q = {
        select: () => q,
        orderBy: () => q,
        limit: () => q,
        startAfter: () => q,
        where: () => q,
        async get() {
          const docs = [...store.entries()]
            .filter(([k]) => k.startsWith(`${name}/`))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => {
              const id = k.slice(name.length + 1);
              const ref = docRef(name, id);
              return { id, ref, exists: true, data: () => ({ ...v }) };
            });
          return { docs, empty: docs.length === 0, size: docs.length };
        },
      };
      return q;
    };
    const fakeDb = {
      collection(name) {
        return { doc: (id) => docRef(name, id), ...queryFor(name), limit: () => queryFor(name) };
      },
      async runTransaction(fn) {
        return fn({
          get: async (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
          update: (ref, payload) => { ref.update(payload); },
        });
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-token' });
    const noIp = (password) => verifyStaff.run({ rawRequest: { headers: {} }, data: { username: 'admin', password } });
    const withIp = (password) => verifyStaff.run({
      rawRequest: { headers: { 'x-forwarded-for': '198.51.100.7' } },
      data: { username: 'admin', password },
    });
    try {
      invalidateStaffScanCache(fakeDb);
      // Five failed passwords with no derivable client IP must not engage
      // the shared staff:pw_ip:unknown limiter or the staff:admin:unknown
      // lockout: the 6th call still reaches password verification. The
      // per-account global failure budget still bounds guessing.
      for (let i = 0; i < 5; i++) {
        const bad = await noIp('wrong-password');
        assert.equal(bad.success, false, `no-IP bad password #${i + 1} must reach verification, not a lockout`);
      }
      const ok = await noIp('correct-password');
      assert.equal(ok.success, true, 'correct password still signs in after 5 no-IP failures');
      assert.equal(
        [...store.keys()].some((k) => k.startsWith('login_attempts/')),
        false,
        'no-IP password failures must not write any login_attempts lockout bucket',
      );

      // With an IP present the per-user+IP 5-failure lockout still engages.
      for (let i = 0; i < 5; i++) {
        const bad = await withIp('wrong-password');
        assert.equal(bad.success, false);
      }
      await assert.rejects(
        withIp('correct-password'),
        (err) => err?.code === 'resource-exhausted',
        'per-user+IP lockout must still engage when an IP is derivable',
      );
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('checkRateLimit re-enforces lockout when a concurrent failure re-locks inside the cleanup transaction', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const { checkRateLimit } = require('../lib/util/security');
    const origGetFirestore = firestoreMod.getFirestore;
    let getCalls = 0;
    let deleted = false;
    const expiredDate = new Date(Date.now() - 60_000);
    const activeLockDate = new Date(Date.now() + 10 * 60_000);

    const fakeRef = {
      async get() {
        getCalls++;
        // First read (outside tx) sees an expired lockout; tx.get sees a concurrent re-lock.
        const lockedUntil = getCalls === 1 ? expiredDate : activeLockDate;
        return {
          exists: true,
          data: () => ({ fails: 5, lockedUntil: { toDate: () => lockedUntil } }),
        };
      },
    };

    firestoreMod.getFirestore = () => ({
      collection: () => ({ doc: () => fakeRef }),
      async runTransaction(fn) {
        const tx = {
          get: (ref) => ref.get(),
          delete: () => { deleted = true; },
        };
        return fn(tx);
      },
    });

    try {
      await assert.rejects(
        checkRateLimit('staff:admin:203.0.113.10'),
        (err) => err?.code === 'resource-exhausted',
      );
      assert.equal(deleted, false, 'active concurrent lockout must not be deleted');
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
    }
  });

  test('fetchAllStaffAccountDocs pages past 50 accounts instead of truncating', async () => {
    const all = Array.from({ length: 120 }, (_, i) => ({ id: `user${i}` }));
    let pages = 0;
    const db = {
      collection: () => ({
        select: () => {
          const q = {
            _after: null,
            _limit: 50,
            orderBy: () => q,
            limit: (n) => { q._limit = n; return q; },
            startAfter: (doc) => { q._after = doc; return q; },
            get: async () => {
              pages += 1;
              const start = q._after ? all.findIndex((d) => d.id === q._after.id) + 1 : 0;
              const docs = all.slice(start, start + q._limit);
              return { empty: docs.length === 0, docs };
            },
          };
          return q;
        },
      }),
    };
    const docs = await fetchAllStaffAccountDocs(db, ['pinHash']);
    assert.equal(docs.length, 120, 'every account is seen, not just the first page');
    assert.equal(docs[119].id, 'user119');
    assert.equal(pages, 3, 'fetched in 50-doc pages');
  });

  test('verifyStaff PIN login uses the indexed fingerprint query instead of scanning a large staff roster', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const { verifyStaff, pinIndexDocId } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    const pinHash = await hashPasswordAsync('123456');
    for (let i = 0; i < 500; i += 1) {
      store.set(`staff_accounts/user${i}`, {
        username: `user${i}`,
        role: 'staff',
        pinHash,
        pinFingerprint: pinIndexDocId(String(100000 + i)),
      });
    }
    let staffDocReads = 0;
    let staffQueryCalls = 0;
    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      const ref = {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, id, ref, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() { store.delete(key); },
      };
      return ref;
    };
    const matches = (data, filters) => filters.every(({ field, op, value }) => {
      const v = data[field];
      if (op === '==') return v === value;
      if (op === '>') return typeof v === 'string' && v > value;
      return true;
    });
    const makeQuery = (name, filters = []) => {
      const q = {
        _limit: 50,
        _filters: filters,
        select: () => q,
        orderBy: () => q,
        limit: (n) => { q._limit = n; return q; },
        startAfter: () => q,
        where: (field, op, value) => makeQuery(name, [...filters, { field, op, value }]),
        count: () => ({
          async get() {
            const count = [...store.entries()]
              .filter(([k, v]) => k.startsWith(`${name}/`) && matches(v, filters))
              .length;
            return { data: () => ({ count }) };
          },
        }),
        async get() {
          if (name === 'staff_accounts') staffQueryCalls += 1;
          const docs = [...store.entries()]
            .filter(([k, v]) => k.startsWith(`${name}/`) && matches(v, filters))
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .slice(0, q._limit)
            .map(([k, data]) => {
              const id = k.slice(name.length + 1);
              if (name === 'staff_accounts') staffDocReads += 1;
              return { id, ref: docRef(name, id), data: () => ({ ...data }) };
            });
          return { empty: docs.length === 0, docs, size: docs.length };
        },
      };
      return q;
    };
    const fakeDb = {
      collection(name) {
        return { doc: (id) => docRef(name, id), ...makeQuery(name) };
      },
      async runTransaction(fn) {
        return fn({
          get: (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
          update: (ref, payload) => { ref.update(payload); },
        });
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-token' });
    try {
      const first = await verifyStaff.run({
        data: { pin: '999999' },
        rawRequest: { headers: { 'x-forwarded-for': '198.51.100.99' } },
      });
      assert.equal(first.success, false);
      const readsAfterFirst = staffDocReads;
      const queriesAfterFirst = staffQueryCalls;
      assert.ok(readsAfterFirst <= 1, `wrong PIN reads at most the seed-check doc, got ${readsAfterFirst}`);
      const second = await verifyStaff.run({
        data: { pin: '999999' },
        rawRequest: { headers: { 'x-forwarded-for': '198.51.100.99' } },
      });
      assert.equal(second.success, false);
      assert.equal(staffDocReads, readsAfterFirst, 'repeat wrong PIN reads no staff_accounts docs');
      assert.ok(staffQueryCalls - queriesAfterFirst <= 2, 'repeat wrong PIN runs the fingerprint query and one race retry');
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('verifyStaff PIN login retries the fingerprint query when a concurrent backfill lands after the first query', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const { verifyStaff, pinIndexDocId } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    const pinHash = await hashPasswordAsync('123456');
    store.set('staff_accounts/alice', { username: 'alice', role: 'staff', pinHash });
    const fp = pinIndexDocId('123456');
    let fpQueries = 0;
    let backfilled = false;
    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      const ref = {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, id, ref, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() { store.delete(key); },
      };
      return ref;
    };
    const matches = (data, filters) => filters.every(({ field, op, value }) => {
      const v = data[field];
      if (op === '==') return v === value;
      if (op === '>') return typeof v === 'string' && v > value;
      return true;
    });
    const makeQuery = (name, filters = []) => {
      const q = {
        _limit: 50,
        _filters: filters,
        select: () => q,
        orderBy: () => q,
        limit: (n) => { q._limit = n; return q; },
        startAfter: () => q,
        where: (field, op, value) => makeQuery(name, [...filters, { field, op, value }]),
        count: () => ({
          async get() {
            const count = [...store.entries()]
              .filter(([k, v]) => k.startsWith(`${name}/`) && matches(v, filters))
              .length;
            return { data: () => ({ count }) };
          },
        }),
        async get() {
          const isFpQuery = name === 'staff_accounts' && filters.some((f) => f.field === 'pinFingerprint' && f.op === '==');
          if (isFpQuery) {
            fpQueries += 1;
            if (!backfilled) {
              // Snapshot taken before a concurrent login backfills alice.
              backfilled = true;
              store.set('staff_accounts/alice', { ...store.get('staff_accounts/alice'), pinFingerprint: fp });
              return { empty: true, docs: [], size: 0 };
            }
          }
          const docs = [...store.entries()]
            .filter(([k, v]) => k.startsWith(`${name}/`) && matches(v, filters))
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .slice(0, q._limit)
            .map(([k, data]) => {
              const id = k.slice(name.length + 1);
              return { id, ref: docRef(name, id), exists: true, data: () => ({ ...data }) };
            });
          return { empty: docs.length === 0, docs, size: docs.length };
        },
      };
      return q;
    };
    const fakeDb = {
      collection(name) {
        return { doc: (id) => docRef(name, id), ...makeQuery(name) };
      },
      async runTransaction(fn) {
        return fn({
          get: (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
          update: (ref, payload) => { ref.update(payload); },
        });
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-token' });
    try {
      const res = await verifyStaff.run({
        data: { pin: '123456' },
        rawRequest: { headers: { 'x-forwarded-for': '198.51.100.77' } },
      });
      assert.equal(res.success, true, 'login succeeds after the retry query sees the backfilled account');
      assert.equal(res.username, 'alice');
      assert.equal(fpQueries, 2, 'fingerprint query is retried once after the concurrent backfill');
      assert.equal(store.get('staff_accounts/alice').pinFingerprint, fp, 'backfill stamps the fingerprint');
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('verifyStaff PIN login still falls back to the legacy scan when a never-fingerprinted account exists', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const { verifyStaff, pinIndexDocId } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    const pinHash = await hashPasswordAsync('123456');
    store.set('staff_accounts/legacy', { username: 'legacy', role: 'staff', pinHash });
    let fullScans = 0;
    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      const ref = {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, id, ref, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() { store.delete(key); },
      };
      return ref;
    };
    const matches = (data, filters) => filters.every(({ field, op, value }) => {
      const v = data[field];
      if (op === '==') return v === value;
      if (op === '>') return typeof v === 'string' && v > value;
      return true;
    });
    const makeQuery = (name, filters = []) => {
      const q = {
        _limit: 50,
        _filters: filters,
        select: () => q,
        orderBy: () => q,
        limit: (n) => { q._limit = n; return q; },
        startAfter: () => q,
        where: (field, op, value) => makeQuery(name, [...filters, { field, op, value }]),
        count: () => ({
          async get() {
            const count = [...store.entries()]
              .filter(([k, v]) => k.startsWith(`${name}/`) && matches(v, filters))
              .length;
            return { data: () => ({ count }) };
          },
        }),
        async get() {
          if (name === 'staff_accounts' && filters.length === 0) fullScans += 1;
          const docs = [...store.entries()]
            .filter(([k, v]) => k.startsWith(`${name}/`) && matches(v, filters))
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .slice(0, q._limit)
            .map(([k, data]) => {
              const id = k.slice(name.length + 1);
              return { id, ref: docRef(name, id), exists: true, data: () => ({ ...data }) };
            });
          return { empty: docs.length === 0, docs, size: docs.length };
        },
      };
      return q;
    };
    const fakeDb = {
      collection(name) {
        return { doc: (id) => docRef(name, id), ...makeQuery(name) };
      },
      async runTransaction(fn) {
        return fn({
          get: (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
          update: (ref, payload) => { ref.update(payload); },
        });
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-token' });
    try {
      const res = await verifyStaff.run({
        data: { pin: '123456' },
        rawRequest: { headers: { 'x-forwarded-for': '198.51.100.78' } },
      });
      assert.equal(res.success, true, 'legacy account still logs in through the bounded scan');
      assert.equal(res.username, 'legacy');
      assert.ok(fullScans >= 1, 'legacy scan ran because the collection is not fully fingerprinted');
      assert.equal(store.get('staff_accounts/legacy').pinFingerprint, pinIndexDocId('123456'), 'successful login backfills the fingerprint');
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('updateStaffPin checks legacy accounts even when a stale fingerprint candidate exists, then uses the indexed path', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const origGetAuth = authMod.getAuth;
    authMod.getAuth = () => ({ verifyIdToken: async () => ({ uid: 'staff_admin' }) });
    const { updateStaffPin, pinIndexDocId } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const store = new Map();
    store.set('staff_accounts/admin', {
      username: 'admin',
      role: 'admin',
      passwordHash: await hashPasswordAsync('correct-password'),
      pinHash: await hashPasswordAsync('111111'),
      pinFingerprint: pinIndexDocId('111111'),
    });
    store.set('staff_accounts/stale', {
      username: 'stale',
      role: 'staff',
      pinHash: await hashPasswordAsync('222222'),
      pinFingerprint: pinIndexDocId('654321'),
    });
    store.set('staff_accounts/legacy', {
      username: 'legacy',
      role: 'staff',
      pinHash: await hashPasswordAsync('654321'),
    });
    let fullScans = 0;
    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      const ref = {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, id, ref, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() { store.delete(key); },
      };
      return ref;
    };
    const matches = (data, filters) => filters.every(({ field, op, value }) => {
      const v = data[field];
      if (op === '==') return v === value;
      if (op === '>') return typeof v === 'string' && v > value;
      return true;
    });
    const makeQuery = (name, filters = []) => {
      const q = {
        _limit: 50,
        _filters: filters,
        select: () => q,
        orderBy: () => q,
        limit: (n) => { q._limit = n; return q; },
        startAfter: () => q,
        where: (field, op, value) => makeQuery(name, [...filters, { field, op, value }]),
        count: () => ({
          async get() {
            const count = [...store.entries()]
              .filter(([k, v]) => k.startsWith(`${name}/`) && matches(v, filters))
              .length;
            return { data: () => ({ count }) };
          },
        }),
        async get() {
          if (name === 'staff_accounts' && filters.length === 0) fullScans += 1;
          const docs = [...store.entries()]
            .filter(([k, v]) => k.startsWith(`${name}/`) && matches(v, filters))
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .slice(0, q._limit)
            .map(([k, data]) => {
              const id = k.slice(name.length + 1);
              return { id, ref: docRef(name, id), exists: true, data: () => ({ ...data }) };
            });
          return { empty: docs.length === 0, docs, size: docs.length };
        },
      };
      return q;
    };
    const fakeDb = {
      collection(name) {
        return { doc: (id) => docRef(name, id), ...makeQuery(name) };
      },
      async runTransaction(fn) {
        return fn({
          get: (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
          update: (ref, payload) => { ref.update(payload); },
        });
      },
    };
    firestoreMod.getFirestore = () => fakeDb;
    const asAdmin = (data) => updateStaffPin.run({
      auth: { uid: 'staff_admin', token: { role: 'admin' } },
      rawRequest: { headers: { authorization: 'Bearer seam-token' } },
      data,
    });
    try {
      await assert.rejects(
        asAdmin({ currentPassword: 'correct-password', newPin: '654321' }),
        (err) => err && err.code === 'invalid-argument' && /Unable to set this PIN/.test(err.message),
        'legacy account holding the PIN blocks the update even though a stale fingerprint candidate exists',
      );
      assert.ok(fullScans >= 1, 'legacy scan ran after the stale fingerprint candidate failed verification');
      store.delete('staff_accounts/legacy');
      fullScans = 0;
      const res = await asAdmin({ currentPassword: 'correct-password', newPin: '654321' });
      assert.equal(res.success, true, 'fully fingerprinted collection updates through the indexed path');
      assert.equal(fullScans, 0, 'no full staff_accounts scan when every account is fingerprinted');
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });

  test('verifyStaff PIN login prunes a stale pin index transactionally and backfills the real account', async () => {
    const firestoreMod = require('firebase-admin/firestore');
    const authMod = require('firebase-admin/auth');
    const { verifyStaff, pinIndexDocId } = require('../lib/auth/verify_staff');
    const origGetFirestore = firestoreMod.getFirestore;
    const origGetAuth = authMod.getAuth;
    const store = new Map();
    const adminPinHash = await hashPasswordAsync('1234');
    store.set('staff_accounts/admin', { username: 'admin', role: 'admin', pinHash: adminPinHash });
    // Index points at a deleted account, so the fast path misses and the
    // stale doc must be pruned inside a transaction before the scan fallback.
    const pinFp = pinIndexDocId('1234');
    store.set(`staff_pin_index/${pinFp}`, { staffDocId: 'ghost' });

    const docRef = (col, id) => {
      const key = `${col}/${id}`;
      return {
        id,
        async get() {
          const data = store.get(key);
          return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
        },
        async set(payload, opts) {
          const prev = opts?.merge ? (store.get(key) || {}) : {};
          store.set(key, { ...prev, ...payload });
        },
        async update(payload) {
          const prev = store.get(key) || {};
          store.set(key, { ...prev, ...payload });
        },
        async delete() {
          store.delete(key);
        },
      };
    };
    const queryFor = (name) => {
      const q = {
        _limit: 50,
        select: () => q,
        orderBy: () => q,
        limit: (n) => { q._limit = n; return q; },
        startAfter: () => q,
        async get() {
          const docs = [...store.entries()]
            .filter(([k]) => k.startsWith(`${name}/`))
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .slice(0, q._limit)
            .map(([k, data]) => {
              const id = k.slice(name.length + 1);
              return { id, ref: docRef(name, id), data: () => ({ ...data }) };
            });
          return { empty: docs.length === 0, docs };
        },
      };
      return q;
    };
    const fakeDb = {
      collection(name) {
        return { doc: (id) => docRef(name, id), ...queryFor(name), select: () => queryFor(name) };
      },
      async runTransaction(fn) {
        const tx = {
          get: (ref) => ref.get(),
          set: (ref, payload, opts) => { ref.set(payload, opts); },
          delete: (ref) => { ref.delete(); },
        };
        return fn(tx);
      },
    };

    firestoreMod.getFirestore = () => fakeDb;
    authMod.getAuth = () => ({ createCustomToken: async () => 'fake-custom-token' });
    try {
      const res = await verifyStaff.run({
        data: { pin: '1234' },
        rawRequest: { headers: { 'x-forwarded-for': '198.51.100.42' } },
      });
      assert.equal(res.success, true, 'scan fallback still verifies the PIN');
      assert.equal(res.role, 'admin');
      assert.equal(
        store.get(`staff_pin_index/${pinFp}`)?.staffDocId,
        'admin',
        'stale index pruned in the transaction, then backfilled for the real account',
      );
    } finally {
      firestoreMod.getFirestore = origGetFirestore;
      authMod.getAuth = origGetAuth;
    }
  });
});

describe('staff auth: ensureStaffSeeded negative cache (reliability)', () => {
  // A fresh fake db object per case: the per-db WeakMap caches start empty
  // by construction, so no reset hook is needed.
  function fakeSeedDb({ empty }) {
    let reads = 0;
    const db = {
      collection() {
        return {
          limit() {
            return {
              async get() {
                reads++;
                return { empty, docs: [] };
              },
            };
          },
        };
      },
    };
    return { db, reads: () => reads };
  }

  test('misconfigured verdict is negative-cached: repeat calls throw without another read or log line', async () => {
    const { logger } = require('firebase-functions');
    const savedFlag = process.env.LUNA_SEED_STAFF_ACCOUNTS;
    delete process.env.LUNA_SEED_STAFF_ACCOUNTS;
    const { db, reads } = fakeSeedDb({ empty: true });
    const origError = logger.error;
    let errorLines = 0;
    logger.error = () => { errorLines++; };
    try {
      await assert.rejects(() => ensureStaffSeeded(db), (err) => err && err.code === 'internal');
      await assert.rejects(() => ensureStaffSeeded(db), (err) => err && err.code === 'internal');
      await assert.rejects(() => ensureStaffSeeded(db), (err) => err && err.code === 'internal');
      assert.equal(reads(), 1, 'only the first call paid a Firestore read');
      assert.equal(errorLines, 1, 'the flood brake state is logged once, not per attempt');
    } finally {
      logger.error = origError;
      if (savedFlag === undefined) delete process.env.LUNA_SEED_STAFF_ACCOUNTS;
      else process.env.LUNA_SEED_STAFF_ACCOUNTS = savedFlag;
    }
  });

  test('non-empty collection still resolves and caches the positive verdict', async () => {
    const { db, reads } = fakeSeedDb({ empty: false });
    await ensureStaffSeeded(db);
    await ensureStaffSeeded(db);
    assert.equal(reads(), 1, 'positive verdict cached after first read');
  });

  test('P-5: concurrent cold callers share one in-flight seed check', async () => {
    const { db, reads } = fakeSeedDb({ empty: false });
    // Fire ten "cold" calls without awaiting in between: only the first may
    // read; the rest must join the in-flight promise (single-flight) and the
    // settled TTL cache covers anything that arrives after.
    await Promise.all(Array.from({ length: 10 }, () => ensureStaffSeeded(db)));
    assert.equal(reads(), 1, 'ten concurrent cold callers paid exactly one read');
  });
});
