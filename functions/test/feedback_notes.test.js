const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateFeedbackInput,
  clampFeedbackLimit,
  formatFeedbackTelegramMessage,
  normalizeFeedbackDoc,
  parseTelegramChatIds,
  isMissingIndexError,
  fetchFeedbackNotesList,
  deliverFeedbackTelegram,
  parseFeedbackIdempotencyKey,
  feedbackIdempotencyDocId,
  feedbackPayloadFingerprint,
  hashRateKeyPart,
  FEEDBACK_MAX_LIST_LIMIT,
} = require('../lib/feedback/notes');

test('validateFeedbackInput accepts valid bug/idea/menu notes and trims fields', () => {
  const res = validateFeedbackInput({
    category: 'MENU',
    message: '  Unta naay mango shake!  ',
    contact: '  Ana / 0917...  ',
    page: '/kiosk/receipt',
    orderNumber: 'ORD-1234',
    viewport: '390x844',
  });
  assert.equal(res.honeypot, false);
  assert.deepEqual(res.payload, {
    category: 'menu',
    message: 'Unta naay mango shake!',
    contact: 'Ana / 0917...',
    page: '/kiosk/receipt',
    orderNumber: 'ORD-1234',
    viewport: '390x844',
  });
});

test('validateFeedbackInput silently flags honeypot submissions', () => {
  const res = validateFeedbackInput({
    category: 'bug',
    message: 'spam',
    website: 'https://spam.example',
  });
  assert.equal(res.honeypot, true);
  assert.equal(res.payload, undefined);
});

test('validateFeedbackInput rejects invalid categories and too-short messages', () => {
  assert.throws(
    () => validateFeedbackInput({ category: 'other', message: 'hello there' }),
    /Invalid feedback category/,
  );
  assert.throws(
    () => validateFeedbackInput({ category: 'bug', message: 'hi' }),
    /at least 3 characters/,
  );
  assert.throws(
    () => validateFeedbackInput({ category: 'idea', message: 'x'.repeat(501) }),
    /too long/,
  );
});

test('M7: no-IP feedback rate buckets are scoped by a hashed idempotency key, never raw', () => {
  const a = hashRateKeyPart('550e8400-e29b-41d4-a716-446655440000');
  const b = hashRateKeyPart('550e8400-e29b-41d4-a716-446655440001');
  assert.equal(a.length, 16);
  assert.notEqual(a, b, 'distinct idempotency keys open distinct buckets');
  assert.ok(!a.includes('550e8400'), 'the raw key never lands in a bucket key');
  assert.equal(hashRateKeyPart('x'), hashRateKeyPart('x'), 'deterministic per instance of the same key');
});

test('D2: no-IP feedback charges the shared ceiling once per call and refunds it on dedupe', async () => {
  // Review round 2 N2: the no-IP ceiling (FEEDBACK_NOIP_CEILING_MAX) bounds a
  // key-rotating flood; without a counting-limiter test, a regression that
  // drops the ceiling charge would pass CI silently.
  const firestoreMod = require('firebase-admin/firestore');
  const { submitFeedback, FEEDBACK_NOIP_CEILING_MAX } = require('../lib/feedback/notes');
  const origGetFirestore = firestoreMod.getFirestore;
  const store = new Map();
  const docRef = (col, id) => ({
    id,
    async get() {
      const data = store.get(`${col}/${id}`);
      return { exists: data !== undefined, data: () => data };
    },
    async create(data) {
      const key = `${col}/${id}`;
      if (store.has(key)) {
        const err = new Error('ALREADY_EXISTS');
        err.code = 6;
        throw err;
      }
      store.set(key, { ...data });
    },
    async update() {},
  });
  const fakeDb = {
    collection(name) {
      return { doc: (id) => docRef(name, id ?? `rand-${store.size}`) };
    },
  };
  firestoreMod.getFirestore = () => fakeDb;
  // Count limiter charges without a real Firestore: the ceiling and scoped
  // keys share enforceFixedWindowRateLimit/releaseWindowSlot, both stubbed
  // here to record (key, max) charges and refunds.
  const securityMod = require('../lib/util/security');
  const origEnforce = securityMod.enforceFixedWindowRateLimit;
  const origRelease = securityMod.releaseWindowSlot;
  const charges = [];
  const releases = [];
  securityMod.enforceFixedWindowRateLimit = async (key, max) => {
    charges.push(`${key}|${max}`);
    return 0;
  };
  securityMod.releaseWindowSlot = async (key) => {
    releases.push(key);
  };
  const payload = {
    category: 'bug',
    message: 'Checkout button lagged',
    contact: 'Ana',
    page: '/kiosk/checkout',
    orderNumber: '',
    viewport: '390x844',
    website: '',
    idempotencyKey: 'ceiling-probe-0001',
  };
  // No IP anywhere: clientIpFromRequest returns '' (headers present but no
  // x-forwarded-for/ip/socket address).
  const rawRequest = { headers: { 'content-type': 'application/json' } };
  try {
    const first = await submitFeedback.run({ data: payload, rawRequest });
    assert.equal(first.success, true);
    assert.ok(
      charges.some((c) => c === `feedback:noip-ceiling|${FEEDBACK_NOIP_CEILING_MAX}`),
      'the shared no-IP ceiling is charged at its max',
    );
    assert.equal(releases.length, 0, 'a fresh note keeps both charges (no refund)');

    charges.length = 0;
    const retry = await submitFeedback.run({ data: { ...payload, viewport: '844x390' }, rawRequest });
    assert.equal(retry.duplicate, true);
    assert.ok(
      charges.some((c) => c === `feedback:noip-ceiling|${FEEDBACK_NOIP_CEILING_MAX}`),
      'the retry charges the ceiling again before deduping',
    );
    assert.ok(releases.includes('feedback:noip-ceiling'), 'the dedupe path refunds the ceiling slot');
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
    securityMod.enforceFixedWindowRateLimit = origEnforce;
    securityMod.releaseWindowSlot = origRelease;
  }
});

test('feedback idempotency keys parse strictly, derive stable doc ids, and bind to the payload', () => {
  assert.equal(parseFeedbackIdempotencyKey(' 550e8400-e29b-41d4-a716-446655440000 '), '550e8400-e29b-41d4-a716-446655440000');
  assert.equal(parseFeedbackIdempotencyKey('short'), null);
  assert.equal(parseFeedbackIdempotencyKey('has spaces in it'), null);
  assert.equal(parseFeedbackIdempotencyKey(12345), null);
  assert.equal(parseFeedbackIdempotencyKey(undefined), null);

  const docId = feedbackIdempotencyDocId('550e8400-e29b-41d4-a716-446655440000');
  assert.match(docId, /^[0-9a-f]{64}$/);
  assert.equal(docId, feedbackIdempotencyDocId('550e8400-e29b-41d4-a716-446655440000'));
  assert.notEqual(docId, feedbackIdempotencyDocId('550e8400-e29b-41d4-a716-446655440001'));

  const payload = { category: 'idea', message: 'More parking please', contact: '', page: '/', orderNumber: '', viewport: '390x844' };
  assert.equal(feedbackPayloadFingerprint(payload), feedbackPayloadFingerprint({ ...payload }));
  assert.notEqual(feedbackPayloadFingerprint(payload), feedbackPayloadFingerprint({ ...payload, message: 'Different note' }));
});

test('submitFeedback dedupes a retried note by idempotency key and rejects key reuse with different content', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const { submitFeedback } = require('../lib/feedback/notes');
  const origGetFirestore = firestoreMod.getFirestore;
  const store = new Map();
  const docRef = (col, id) => ({
    id,
    async get() {
      const data = store.get(`${col}/${id}`);
      return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
    },
    async create(data) {
      const key = `${col}/${id}`;
      if (store.has(key)) {
        const err = new Error('ALREADY_EXISTS');
        err.code = 6;
        throw err;
      }
      store.set(key, { ...data });
    },
    async update(data) {
      const key = `${col}/${id}`;
      store.set(key, { ...(store.get(key) || {}), ...data });
    },
  });
  const fakeDb = {
    collection(name) {
      return { doc: (id) => docRef(name, id ?? `rand-${store.size}`) };
    },
  };
  firestoreMod.getFirestore = () => fakeDb;
  // Audit M1/D1: submitFeedback fails closed on inconclusive revocation
  // checks, so the staff seam carries a live bearer (Auth mocked to
  // resolve) — as production callFn traffic does.
  const authMod = require('firebase-admin/auth');
  const origGetAuth = authMod.getAuth;
  authMod.getAuth = () => ({ verifyIdToken: async () => ({ uid: 'staff_anna' }) });
  const staffAuth = { uid: 'staff_anna', token: { role: 'staff' } };
  const staffHeaders = { authorization: 'Bearer live-token' };
  const payload = {
    category: 'bug',
    message: 'Checkout button lagged',
    contact: 'Ana',
    page: '/kiosk/checkout',
    orderNumber: '',
    viewport: '390x844',
    website: '',
    idempotencyKey: 'test-retry-key-0001',
  };
  try {
    const first = await submitFeedback.run({ data: payload, auth: staffAuth, rawRequest: { headers: staffHeaders } });
    assert.equal(first.success, true);
    assert.equal(first.duplicate, undefined);
    assert.equal(store.size, 1);

    // A retry moments later (even with a resized viewport) returns the same
    // note instead of writing a second one.
    const retry = await submitFeedback.run({
      data: { ...payload, viewport: '844x390' },
      auth: staffAuth,
      rawRequest: { headers: staffHeaders },
    });
    assert.equal(retry.success, true);
    assert.equal(retry.duplicate, true);
    assert.equal(retry.id, first.id);
    assert.equal(store.size, 1, 'retry must not write a second note');

    await assert.rejects(
      submitFeedback.run({
        data: { ...payload, message: 'A different note entirely' },
        auth: staffAuth,
        rawRequest: { headers: staffHeaders },
      }),
      /Idempotency key was already used for a different note/,
    );
    assert.equal(store.size, 1);
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
    authMod.getAuth = origGetAuth;
  }
});

test('submitFeedback duplicate retry costs exactly one Firestore read (audit 2026-12-13)', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const { submitFeedback } = require('../lib/feedback/notes');
  const origGetFirestore = firestoreMod.getFirestore;
  const store = new Map();
  let reads = 0;
  const docRef = (col, id) => ({
    id,
    async get() {
      reads += 1;
      const data = store.get(`${col}/${id}`);
      return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
    },
    async create(data) {
      const key = `${col}/${id}`;
      if (store.has(key)) {
        const err = new Error('ALREADY_EXISTS');
        err.code = 6;
        throw err;
      }
      store.set(key, { ...data });
    },
    async update(data) {
      const key = `${col}/${id}`;
      store.set(key, { ...(store.get(key) || {}), ...data });
    },
  });
  const fakeDb = {
    collection(name) {
      return { doc: (id) => docRef(name, id ?? `rand-${store.size}`) };
    },
  };
  firestoreMod.getFirestore = () => fakeDb;
  const authMod = require('firebase-admin/auth');
  const origGetAuth = authMod.getAuth;
  authMod.getAuth = () => ({ verifyIdToken: async () => ({ uid: 'staff_anna' }) });
  const staffAuth = { uid: 'staff_anna', token: { role: 'staff' } };
  const staffHeaders = { authorization: 'Bearer live-token' };
  const payload = {
    category: 'bug',
    message: 'Checkout button lagged',
    contact: 'Ana',
    page: '/kiosk/checkout',
    orderNumber: '',
    viewport: '390x844',
    website: '',
    idempotencyKey: 'single-read-retry-key-001',
  };
  try {
    await submitFeedback.run({ data: payload, auth: staffAuth, rawRequest: { headers: staffHeaders } });
    assert.equal(store.size, 1);
    const retryReadsBefore = reads;
    const retry = await submitFeedback.run({
      data: { ...payload, viewport: '844x390' },
      auth: staffAuth,
      rawRequest: { headers: staffHeaders },
    });
    assert.equal(retry.duplicate, true);
    assert.equal(reads - retryReadsBefore, 1, 'duplicate retry must reuse the snapshot it already read, not re-read');
    assert.equal(store.size, 1);
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
    authMod.getAuth = origGetAuth;
  }
});

test('formatFeedbackTelegramMessage formats plain text safely with optional metadata', () => {
  const text = formatFeedbackTelegramMessage({
    category: 'bug',
    message: 'Cart button *flickered* on [mobile]_test',
    contact: '',
    page: '/menu/',
    orderNumber: 'ORD-42',
    viewport: '390x844',
  });
  assert.match(text, /NEW CUSTOMER NOTE · Something broke/);
  assert.match(text, /Cart button \*flickered\* on \[mobile\]_test/);
  assert.match(text, /From: Anonymous/);
  assert.match(text, /Page: \/menu\//);
  assert.match(text, /Order: ORD-42/);
  assert.match(text, /Screen: 390x844/);
});

test('clampFeedbackLimit and parseTelegramChatIds handle edge inputs', () => {
  assert.equal(clampFeedbackLimit(undefined), 100);
  assert.equal(clampFeedbackLimit(0), 1);
  assert.equal(clampFeedbackLimit(999), FEEDBACK_MAX_LIST_LIMIT);
  assert.deepEqual(parseTelegramChatIds(' 123 , , -456 '), ['123', '-456']);
});

test('normalizeFeedbackDoc coerces unknown status/category and timestamps', () => {
  const dto = normalizeFeedbackDoc('abc123', {
    category: 'unknown',
    status: 'weird',
    message: 'Love the fries',
    createdAt: { toDate: () => new Date('2026-12-03T04:00:00.000Z') },
    telegramSent: true,
  });
  assert.equal(dto.id, 'abc123');
  assert.equal(dto.category, 'idea');
  assert.equal(dto.status, 'open');
  assert.equal(dto.createdAt, '2026-12-03T04:00:00.000Z');
  assert.equal(dto.telegramSent, true);
  assert.equal(dto.resolvedAt, null);
});

test('isMissingIndexError detects Firestore missing-index errors and ignores unrelated ones', () => {
  assert.equal(isMissingIndexError({ code: 9, message: 'FAILED_PRECONDITION: The query requires an index.' }), true);
  assert.equal(isMissingIndexError({ code: 'failed-precondition', message: 'requires an index' }), true);
  assert.equal(isMissingIndexError({ code: 7, message: 'PERMISSION_DENIED' }), false);
  assert.equal(isMissingIndexError(null), false);
});

test('fetchFeedbackNotesList falls back to paged createdAt scan when composite index is missing', async () => {
  const docs = [
    { id: 'n1', data: () => ({ category: 'bug', status: 'done', message: 'Old done', createdAtIso: '2026-12-03T05:00:00Z' }) },
    { id: 'n2', data: () => ({ category: 'menu', status: 'open', message: 'Open 1', createdAtIso: '2026-12-03T04:00:00Z' }) },
    { id: 'n3', data: () => ({ category: 'idea', status: 'open', message: 'Open 2', createdAtIso: '2026-12-03T03:00:00Z' }) },
  ];
  const fakeCol = {
    where() {
      return {
        orderBy() {
          return {
            limit() {
              return {
                async get() {
                  const err = new Error('9 FAILED_PRECONDITION: The query requires an index.');
                  err.code = 9;
                  throw err;
                },
              };
            },
          };
        },
      };
    },
    orderBy() {
      return {
        limit(n) {
          return { async get() { return { docs: docs.slice(0, n) }; } };
        },
        startAfter(cursor) {
          const idx = docs.findIndex((d) => d.id === cursor.id);
          return {
            limit(n) {
              return { async get() { return { docs: docs.slice(idx + 1, idx + 1 + n) }; } };
            },
          };
        },
      };
    },
  };

  const openNotes = await fetchFeedbackNotesList(fakeCol, 'open', 10);
  assert.deepEqual(openNotes.map((n) => n.id), ['n2', 'n3']);
});

test('getCustomerFeedback aggregates only the other status when a filtered page is complete', async () => {
  const firestoreMod = require('firebase-admin/firestore');
  const { getCustomerFeedback } = require('../lib/feedback/notes');
  const origGetFirestore = firestoreMod.getFirestore;
  const mkDoc = (id, status) => ({
    id,
    data: () => ({
      category: 'idea', message: `msg ${id}`, contact: '', page: '/', orderNumber: '', viewport: '',
      status, telegramSent: true, createdAtIso: '2026-12-03T05:00:00Z',
    }),
  });
  const allDocs = [mkDoc('o1', 'open'), mkDoc('o2', 'open'), mkDoc('d1', 'done'), mkDoc('d2', 'done'), mkDoc('d3', 'done')];
  const aggregated = [];
  const col = {
    where(field, op, value) {
      return {
        orderBy() {
          return {
            limit(n) {
              return { async get() { return { docs: allDocs.filter((d) => d.data().status === value).slice(0, n) }; } };
            },
          };
        },
        count() {
          return {
            async get() {
              aggregated.push(value);
              return { data: () => ({ count: allDocs.filter((d) => d.data().status === value).length }) };
            },
          };
        },
      };
    },
    orderBy() {
      return { limit(n) { return { async get() { return { docs: allDocs.slice(0, n) }; } }; } };
    },
  };
  firestoreMod.getFirestore = () => ({ collection: () => col });
  const asStaff = (data) => getCustomerFeedback.run({ auth: { uid: 'staff_anna', token: { role: 'staff' } }, data });
  try {
    aggregated.length = 0;
    const openRes = await asStaff({ status: 'open', limit: 10 });
    assert.deepEqual(openRes.counts, { open: 2, done: 3, total: 5 });
    assert.deepEqual(aggregated, ['done'], 'a complete open page aggregates only done');

    aggregated.length = 0;
    const doneRes = await asStaff({ status: 'done', limit: 10 });
    assert.deepEqual(doneRes.counts, { open: 2, done: 3, total: 5 });
    assert.deepEqual(aggregated, ['open'], 'a complete done page aggregates only open');

    aggregated.length = 0;
    const allRes = await asStaff({ status: 'all', limit: 10 });
    assert.deepEqual(allRes.counts, { open: 2, done: 3, total: 5 });
    assert.deepEqual(aggregated, [], 'a complete all page derives both counts from the page');

    aggregated.length = 0;
    const truncated = await asStaff({ status: 'open', limit: 1 });
    assert.equal(truncated.notes.length, 1);
    assert.deepEqual([...aggregated].sort(), ['done', 'open'], 'a truncated page aggregates both statuses');
  } finally {
    firestoreMod.getFirestore = origGetFirestore;
  }
});

test('deliverFeedbackTelegram routes through sendToAll in plain text and handles partial delivery', async () => {
  const note = {
    category: 'bug',
    message: 'Checkout button lagged on mobile.',
    contact: 'Ana',
    page: '/kiosk/checkout',
    orderNumber: '',
    viewport: '390x844',
  };

  const calls = [];
  const ok = await deliverFeedbackTelegram(note, 'note_1', async (text, opts) => {
    calls.push({ text, opts });
    return Object.assign([], { deliveredChatIds: ['-100123'] });
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.parse_mode, undefined);
  assert.match(calls[0].text, /Checkout button lagged on mobile\./);

  // Partial delivery where the failure is transient: the missed chat may
  // still succeed on a reconciler retry, so the note must NOT be marked sent.
  const partialTransient = await deliverFeedbackTelegram(note, 'note_2', async () => {
    const err = new Error('1 of 2 failed transiently');
    err.permanent = false;
    err.deliveredChatIds = ['-100123'];
    throw err;
  });
  assert.equal(partialTransient, false);

  // Partial delivery where every failure is permanent: retrying could never
  // reach the failed chats, so the delivered chats count as sent.
  const partialPermanent = await deliverFeedbackTelegram(note, 'note_2b', async () => {
    const err = new Error('1 of 2 failed permanently');
    err.permanent = true;
    err.deliveredChatIds = ['-100123'];
    throw err;
  });
  assert.equal(partialPermanent, true);

  const failed = await deliverFeedbackTelegram(note, 'note_3', async () => {
    const err = new Error('all failed');
    err.deliveredChatIds = [];
    throw err;
  });
  assert.equal(failed, false);
});

test('reconcileUndeliveredFeedback retries stale undelivered notes, bounded', async () => {
  const { reconcileUndeliveredFeedback } = require('../lib/feedback/notes');
  const nowMs = Date.parse('2026-12-08T04:00:00.000Z');
  const iso = (msAgo) => new Date(nowMs - msAgo).toISOString();
  const updates = [];
  const makeDoc = (id, patch) => ({
    id,
    data: () => ({
      category: 'idea',
      message: `msg ${id}`,
      contact: '',
      page: '',
      orderNumber: '',
      viewport: '',
      status: 'open',
      telegramSent: false,
      ...patch,
    }),
    ref: { update: async (p) => { updates.push({ id, patch: p }); } },
  });
  const docs = [
    makeDoc('old1', { createdAtIso: iso(60 * 60 * 1000), telegramAttempts: 1 }),
    makeDoc('fresh1', { createdAtIso: iso(1000), telegramAttempts: 1 }),
    makeDoc('capped1', { createdAtIso: iso(60 * 60 * 1000), telegramAttempts: 5 }),
    makeDoc('fail1', { createdAtIso: iso(60 * 60 * 1000), telegramAttempts: 0, message: 'fail note please' }),
  ];
  const db = {
    collection: () => ({
      where: () => ({
        orderBy: () => ({
          limit: () => ({
            get: async () => ({ docs }),
          }),
        }),
      }),
    }),
  };
  const sentTexts = [];
  const send = async (text) => {
    sentTexts.push(text);
    return Object.assign([], { deliveredChatIds: text.includes('fail note') ? [] : ['chat'] });
  };

  const summary = await reconcileUndeliveredFeedback(db, { nowMs, hasConfig: () => true, send });
  assert.deepEqual(summary, { checked: 2, retried: 2, sent: 1, failed: 1 });
  assert.equal(sentTexts.length, 2, 'fresh and attempt-capped notes are skipped');
  const oldPatch = updates.find((u) => u.id === 'old1')?.patch;
  assert.equal(oldPatch.telegramSent, true);
  assert.equal(oldPatch.telegramAttempts, 2);
  const failPatch = updates.find((u) => u.id === 'fail1')?.patch;
  assert.equal(failPatch.telegramAttempts, 1);
  assert.equal('telegramSent' in failPatch, false);

  const skipped = await reconcileUndeliveredFeedback(db, { nowMs, hasConfig: () => false, send });
  assert.deepEqual(skipped, { checked: 0, retried: 0, sent: 0, failed: 0 });
});

test('reconcileUndeliveredFeedback stops past its time budget without touching later notes', async () => {
  const { reconcileUndeliveredFeedback } = require('../lib/feedback/notes');
  const nowMs = Date.parse('2026-12-08T04:00:00.000Z');
  const iso = (msAgo) => new Date(nowMs - msAgo).toISOString();
  const updates = [];
  const makeDoc = (id) => ({
    id,
    data: () => ({
      category: 'idea', message: `msg ${id}`, contact: '', page: '', orderNumber: '',
      viewport: '', status: 'open', telegramSent: false, telegramAttempts: 1,
      createdAtIso: iso(60 * 60 * 1000),
    }),
    ref: { update: async (p) => { updates.push({ id, patch: p }); } },
  });
  const docs = [makeDoc('n1'), makeDoc('n2'), makeDoc('n3')];
  const db = {
    collection: () => ({
      where: () => ({
        orderBy: () => ({
          limit: () => ({
            get: async () => ({ docs }),
          }),
        }),
      }),
    }),
  };
  // Each send burns 250s of fake wall-clock; the 480s budget must stop the
  // sweep before the third note starts, leaving its attempts untouched.
  let fakeNow = 1_000_000;
  const send = async () => {
    fakeNow += 250_000;
    return Object.assign([], { deliveredChatIds: ['chat'] });
  };
  const summary = await reconcileUndeliveredFeedback(db, {
    nowMs,
    hasConfig: () => true,
    send,
    budgetMs: 480_000,
    clock: () => fakeNow,
  });
  assert.deepEqual(summary, { checked: 2, retried: 2, sent: 2, failed: 0 });
  assert.deepEqual(updates.map((u) => u.id), ['n1', 'n2'], 'n3 must be deferred untouched');
});

test('reconcileUndeliveredFeedback pages past exhausted notes to reach retryable ones', async () => {
  const { reconcileUndeliveredFeedback } = require('../lib/feedback/notes');
  const nowMs = Date.parse('2026-12-08T04:00:00.000Z');
  const iso = (msAgo) => new Date(nowMs - msAgo).toISOString();
  const updates = [];
  const makeDoc = (id, patch) => ({
    id,
    data: () => ({
      category: 'idea',
      message: `msg ${id}`,
      contact: '',
      page: '',
      orderNumber: '',
      viewport: '',
      status: 'open',
      telegramSent: false,
      ...patch,
    }),
    ref: { update: async (p) => { updates.push({ id, patch: p }); } },
  });
  // More attempt-exhausted notes than one scan page, then a retryable note
  // behind them: a single limited query would starve it forever.
  const exhausted = Array.from({ length: 55 }, (_, i) =>
    makeDoc(`x${String(i).padStart(3, '0')}`, { createdAtIso: iso(60 * 60 * 1000), telegramAttempts: 5 }));
  const retryable = makeDoc('zz_retry', { createdAtIso: iso(60 * 60 * 1000), telegramAttempts: 1, message: 'retry me please' });
  const all = [...exhausted, retryable];
  const db = {
    collection: () => ({
      where: () => {
        let cursor = null;
        let lim = null;
        const q = {
          orderBy() { return q; },
          startAfter(doc) { cursor = doc.id; return q; },
          limit(n) { lim = n; return q; },
          async get() {
            let docs = all.filter((d) => !cursor || d.id > cursor);
            if (lim) docs = docs.slice(0, lim);
            return { docs };
          },
        };
        return q;
      },
    }),
  };
  const sentTexts = [];
  const send = async (text) => {
    sentTexts.push(text);
    return Object.assign([], { deliveredChatIds: ['chat'] });
  };

  const summary = await reconcileUndeliveredFeedback(db, { nowMs, hasConfig: () => true, send });
  assert.deepEqual(summary, { checked: 1, retried: 1, sent: 1, failed: 0 });
  assert.equal(sentTexts.length, 1, 'only the retryable note behind the exhausted ones is sent');
  assert.match(sentTexts[0], /retry me please/);
  assert.deepEqual(updates.map((u) => u.id), ['zz_retry']);
  assert.equal(updates[0].patch.telegramSent, true);
});

test('persistWithBackoff retries transient failures and reports exhaustion', async () => {
  const { persistWithBackoff } = require('../lib/feedback/notes');
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls < 3) throw new Error('firestore unavailable');
  };
  assert.equal(await persistWithBackoff(flaky, [0, 0, 0]), true);
  assert.equal(calls, 3);

  let failCalls = 0;
  const always = async () => {
    failCalls += 1;
    throw new Error('still down');
  };
  assert.equal(await persistWithBackoff(always, [0, 0]), false);
  assert.equal(failCalls, 2);
});

test('reconciler persists telegramSent through transient update failures without re-sending', async () => {
  const { reconcileUndeliveredFeedback } = require('../lib/feedback/notes');
  const nowMs = Date.parse('2026-12-08T04:00:00.000Z');
  const successful = [];
  let updateCalls = 0;
  const doc = {
    id: 'note_flaky',
    data: () => ({
      category: 'idea', message: 'persist me please', contact: '', page: '', orderNumber: '',
      viewport: '', status: 'open', telegramSent: false, telegramAttempts: 1,
      createdAtIso: new Date(nowMs - 60 * 60 * 1000).toISOString(),
    }),
    ref: {
      update: async (patch) => {
        updateCalls += 1;
        if (updateCalls < 3) throw new Error('transient firestore failure');
        successful.push(patch);
      },
    },
  };
  const db = { collection: () => ({ where: () => ({ orderBy: () => ({ limit: () => ({ get: async () => ({ docs: [doc] }) }) }) }) }) };
  let sendCalls = 0;
  const send = async () => {
    sendCalls += 1;
    return Object.assign([], { deliveredChatIds: ['chat-a', 'chat-b'] });
  };

  const summary = await reconcileUndeliveredFeedback(db, {
    nowMs, hasConfig: () => true, send, persistBackoffMs: [0, 0, 0],
  });
  assert.deepEqual(summary, { checked: 1, retried: 1, sent: 1, failed: 0 });
  assert.equal(sendCalls, 1, 'Telegram send happens once; only the persist retries');
  assert.equal(successful.length, 1);
  assert.equal(successful[0].telegramSent, true);
  assert.deepEqual(successful[0].telegramDeliveredChatIds, ['chat-a', 'chat-b']);
});

test('reconciler records delivered chats when sent-persist exhausts, then skips them next sweep', async () => {
  const { reconcileUndeliveredFeedback } = require('../lib/feedback/notes');
  const nowMs = Date.parse('2026-12-08T04:00:00.000Z');
  const iso = new Date(nowMs - 60 * 60 * 1000).toISOString();
  const makeDoc = (id, patch, update) => ({
    id,
    data: () => ({
      category: 'idea', message: 'delivered but unrecorded', contact: '', page: '', orderNumber: '',
      viewport: '', status: 'open', telegramSent: false, telegramAttempts: 1, createdAtIso: iso, ...patch,
    }),
    ref: { update },
  });
  const dbFor = (doc) => ({ collection: () => ({ where: () => ({ orderBy: () => ({ limit: () => ({ get: async () => ({ docs: [doc] }) }) }) }) }) });

  // First sweep: the sent-patch exhausts its retries, but the fallback
  // delivered-chats-only update lands.
  const fallbackPatches = [];
  let calls = 0;
  const firstDoc = makeDoc('note_partial', {}, async (patch) => {
    calls += 1;
    if (calls <= 3) throw new Error('transient firestore failure');
    fallbackPatches.push(patch);
  });
  const send1 = async () => Object.assign([], { deliveredChatIds: ['chat-a', 'chat-b'] });
  const first = await reconcileUndeliveredFeedback(dbFor(firstDoc), {
    nowMs, hasConfig: () => true, send: send1, persistBackoffMs: [0, 0, 0],
  });
  assert.equal(first.sent, 1);
  assert.deepEqual(fallbackPatches, [{ telegramDeliveredChatIds: ['chat-a', 'chat-b'] }]);

  // Next sweep: those chats are skipped (sendToAll receives them as
  // skipChatIds and delivers to nobody), and the note finally marks sent.
  const secondPatches = [];
  const secondDoc = makeDoc('note_partial', { telegramDeliveredChatIds: ['chat-a', 'chat-b'], telegramAttempts: 2 }, async (patch) => {
    secondPatches.push(patch);
  });
  const seenOpts = [];
  const send2 = async (text, opts) => {
    seenOpts.push(opts);
    return Object.assign([], { deliveredChatIds: [] });
  };
  const second = await reconcileUndeliveredFeedback(dbFor(secondDoc), {
    nowMs, hasConfig: () => true, send: send2, persistBackoffMs: [0],
  });
  assert.deepEqual(seenOpts[0].skipChatIds, ['chat-a', 'chat-b']);
  assert.equal(second.sent, 1);
  assert.equal(secondPatches[0].telegramSent, true);
  assert.deepEqual(secondPatches[0].telegramDeliveredChatIds, ['chat-a', 'chat-b']);
});
