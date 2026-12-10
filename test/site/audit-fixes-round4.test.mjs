import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { localStamp, sliceCodeUnits } from '../../app/src/kiosk/order.ts';
import { normalizeDraft } from '../../app/src/kiosk/handoff.ts';
import { formatNoteTime } from '../../app/src/staff/notes.ts';

// 2026-12-06T04:00:00Z is 12:00 in Asia/Manila (UTC+8, no DST).
const INSTANT = new Date('2026-12-06T04:00:00.000Z');

test('localStamp renders PHT regardless of device timezone (BUG-2)', () => {
  assert.equal(localStamp(INSTANT), '2026-12-06  12:00');
});

test('formatNoteTime renders PHT regardless of device timezone (BUG-2)', () => {
  assert.match(formatNoteTime(INSTANT.toISOString()), /Dec 6/);
  assert.match(formatNoteTime(INSTANT.toISOString()), /12:00/);
});

test('sliceCodeUnits never splits a surrogate pair at the cut (BUG-4)', () => {
  const pin = '\u{1F4CD}'; // 📍 — two UTF-16 code units
  // 299 BMP chars + pin: a 300-unit cut lands inside the pair.
  const s = 'a'.repeat(299) + pin + 'tail';
  const cut = sliceCodeUnits(s, 300);
  assert.equal(cut.length, 299);
  assert.equal(cut.endsWith(pin), false);
  // Exact fit keeps the pair whole.
  assert.equal(sliceCodeUnits('a'.repeat(298) + pin, 300).length, 300);
  // Short strings pass through untouched.
  assert.equal(sliceCodeUnits('short', 300), 'short');
  // No lone surrogates anywhere in the result.
  assert.doesNotMatch(cut, /[\uD800-\uDFFF]/);
});

test('normalizeDraft truncates address without splitting a surrogate pair (BUG-4)', () => {
  const pin = '\u{1F4CD}';
  const draft = normalizeDraft({
    name: 'Ana',
    phone: '09171234567',
    address: 'a'.repeat(299) + pin + 'tail',
    orderType: 'Delivery',
    paymentMethod: 'Cash',
    lat: 9.02,
    lng: 125.52,
    pinned: true,
    distance: 1,
    pendingDocId: null,
    pendingNumber: null,
  });
  assert.ok(draft, 'draft normalizes');
  assert.equal(draft.address.length, 299);
  assert.doesNotMatch(draft.address, /[\uD800-\uDFFF]/);
});

test('staff filter bars do not declare tab semantics without tabpanels (audit 2026-12-10)', () => {
  // Notes, Payments, and Menu Manager filter bars render pressed-toggle
  // buttons in a group, not tablist/tab: there are no tabpanels, no
  // aria-controls, and no arrow-key pattern, so tab roles would announce
  // semantics that do not exist. The KDS board is the real tab pattern and
  // keeps its roles.
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  for (const rel of ['../../app/src/staff/notes.ts', '../../app/src/staff/payments.ts', '../../app/src/staff/menu-manager.ts']) {
    const src = read(rel);
    assert.doesNotMatch(src, /role="tablist"/, `${rel} must not declare a tablist without tabpanels`);
    assert.doesNotMatch(src, /role="tab"/, `${rel} must not declare tabs without tabpanels`);
    assert.doesNotMatch(src, /aria-selected=/, `${rel} toggle buttons use aria-pressed`);
    assert.match(src, /aria-pressed=/, `${rel} filter buttons expose pressed state`);
  }
  const kds = read('../../app/src/staff/kds.ts');
  assert.match(kds, /role="tablist"/);
  assert.match(kds, /role="tabpanel"/);
});
