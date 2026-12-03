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

  const partial = await deliverFeedbackTelegram(note, 'note_2', async () => {
    const err = new Error('1 of 2 failed');
    err.deliveredChatIds = ['-100123'];
    throw err;
  });
  assert.equal(partial, true);

  const failed = await deliverFeedbackTelegram(note, 'note_3', async () => {
    const err = new Error('all failed');
    err.deliveredChatIds = [];
    throw err;
  });
  assert.equal(failed, false);
});
