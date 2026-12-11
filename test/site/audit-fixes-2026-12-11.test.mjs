import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createStaffCaller } from '../../app/src/staff/call.ts';
import {
  createKdsFeed,
  KDS_POLL_MS,
} from '../../app/src/staff/kds-feed.ts';
import { kdsOrderSignature } from '../../app/src/staff/kds-data.ts';

// Regression tests for the 2026-12-11 read-only audit (bugs / performance /
// reliability). Each test drives the real createKdsFeed state machine with
// the injected fake clock — no emulator, no network.

// Mirrors createFakeClock in staff.test.mjs (same seam, kept local so this
// file stays runnable standalone).
function createFakeClock(start = 1_700_000_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms, interval: null });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms, interval: ms });
      return id;
    },
    clearInterval: (id) => { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, t] of timers) {
          if (t.at <= target && (!earliest || t.at < earliest.at)) {
            earliestId = id;
            earliest = t;
          }
        }
        if (!earliest) break;
        now = earliest.at;
        if (earliest.interval !== null) earliest.at = now + earliest.interval;
        else timers.delete(earliestId);
        earliest.fn();
      }
      now = target;
    },
    pendingTimeouts: () => [...timers.values()].filter((t) => t.interval === null).length,
  };
}

const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

function truncatedFeed({ serverOrders }) {
  const clock = createFakeClock();
  let onEvent = null;
  let syncCalls = 0;
  const feed = createKdsFeed({
    isSignedIn: () => true,
    clock,
    cache: { peek: () => null, write: () => {} },
    call: createStaffCaller({
      invoke: async () => {
        syncCalls++;
        return { success: true, orders: serverOrders(), truncated: false, scanned: serverOrders().length };
      },
      onAuthExpired: () => {},
    }),
    listen: async (ev) => {
      onEvent = ev;
      return () => {};
    },
  });
  return { clock, feed, emitLive: (ev) => onEvent(ev), syncCalls: () => syncCalls };
}

const oldTicket = { id: 'old', orderNumber: '100', status: 'Pending', timestamp: '2026-12-01T00:00:00Z' };
const newTicket = { id: 'new', orderNumber: '200', status: 'Pending', timestamp: '2026-12-08T00:00:00Z' };

test('KDS poll chain survives the tab going hidden while truncated (audit F1)', async () => {
  let server = [oldTicket];
  const { clock, feed, emitLive, syncCalls } = truncatedFeed({ serverOrders: () => server });

  await feed.open();
  await feed.sync();
  await tick();
  // Truncated live window: the poll is the only path seeing the old ticket.
  emitLive({ orders: [newTicket], fromCache: false, docCount: 201, hasDocChanges: true });
  assert.deepEqual(feed.getSnapshot().orders.map((o) => o.id), ['new', 'old']);

  // Hide the tab, then let the scheduled poll fire while hidden. It must not
  // sync (no wasted read), but it must keep the chain alive.
  feed.setHidden(true);
  const callsWhileLive = syncCalls();
  clock.advance(KDS_POLL_MS);
  await tick();
  assert.equal(syncCalls(), callsWhileLive, 'a hidden poll must not fetch');

  // The old ticket completes server-side; show the tab again quickly (<30s,
  // so the ≥30s reconnect path does not fire) and let polls resume.
  server = [newTicket];
  feed.setHidden(false);
  clock.advance(KDS_POLL_MS * 2);
  await tick();
  assert.ok(syncCalls() > callsWhileLive, 'poll chain must survive a hidden gap and keep reconciling');
  assert.deepEqual(
    feed.getSnapshot().orders.map((o) => o.id),
    ['new'],
    'the completed out-of-window ticket must leave the board via the poll',
  );
  feed.dispose();
});

test('KDS setHidden re-arms the poll timer in truncated-live mode with no live timer pending (audit F1)', async () => {
  const { clock, feed, emitLive } = truncatedFeed({ serverOrders: () => [oldTicket] });

  await feed.open();
  await feed.sync();
  await tick();
  emitLive({ orders: [newTicket], fromCache: false, docCount: 201, hasDocChanges: true });

  // Kill the pending poll outright (the pre-fix hidden-fire drop), so no
  // timer is pending when the tab returns: only the setHidden visible
  // branch can re-arm it now. Advancing past two poll intervals while
  // hidden also proves the hidden-reschedule keeps the chain alive —
  // pre-fix, the first fire dropped the timer and nothing remained.
  feed.setHidden(true);
  clock.advance(KDS_POLL_MS * 2);
  await tick();
  feed.setHidden(false);
  assert.ok(clock.pendingTimeouts() >= 1, 'returning visible must leave a poll scheduled in truncated-live mode');
  feed.dispose();
});

test('KDS unchanged live snapshot in truncated mode keeps polling engaged (audit F1)', async () => {
  // Empty server poll: polled stays empty, so the unchanged-snapshot and
  // hasDocChanges:false early returns are actually taken (both are gated on
  // an empty polled set). The truncated live snapshots still engage polling.
  const { clock, feed, emitLive, syncCalls } = truncatedFeed({ serverOrders: () => [] });

  await feed.open();
  await tick();
  emitLive({ orders: [newTicket], fromCache: false, docCount: 201, hasDocChanges: true });
  assert.equal(feed.getSnapshot().truncated, true);

  // Deliver an unchanged metadata-only snapshot twice (the patched early
  // returns): polling must stay engaged across them, so advancing past the
  // poll delay while visible still fetches. (With the hidden-reschedule in
  // place a poll timeout is always pending, so the observable invariant is
  // that the chain still fires a fetch after the early returns.)
  emitLive({ orders: [newTicket], fromCache: false, docCount: 201, hasDocChanges: false });
  emitLive({ orders: [newTicket], fromCache: false, docCount: 201, hasDocChanges: false });

  const callsBefore = syncCalls();
  clock.advance(KDS_POLL_MS * 2);
  await tick();
  assert.ok(syncCalls() > callsBefore, 'an unchanged truncated snapshot must not stop the reconcile poll');
  assert.deepEqual(feed.getSnapshot().orders.map((o) => o.id), ['new']);
  feed.dispose();
});

test('BUG-5: KDS card signatures cannot collide across field boundaries', () => {
  // Raw `|` joins made these two different cards share a signature, and the
  // feed skips the board rebuild on signature equality — a real change
  // (name `A`→`A|B`, status `B|C`→`C`) would never repaint.
  const a = { id: 'x', customerName: 'A|B', status: 'C', items: [] };
  const b = { id: 'x', customerName: 'A', status: 'B|C', items: [] };
  assert.notEqual(kdsOrderSignature(a), kdsOrderSignature(b));
  // Identical orders still share a signature (the skip-rebuild path stays).
  assert.equal(kdsOrderSignature(a), kdsOrderSignature({ ...a }));
  // Multi-line addresses and item names with separators stay unambiguous.
  const c = { id: 'y', customerAddress: 'Line 1\nLine 2', items: [{ name: 'Wrap: Solo', quantity: 2, price: 55 }] };
  const d = { id: 'y', customerAddress: 'Line 1', items: [{ name: 'Wrap', variant: 'Solo\nLine 2', quantity: 2, price: 55 }] };
  assert.notEqual(kdsOrderSignature(c), kdsOrderSignature(d));
});

test('staff showDialog guards showModal against an already-open modal (audit F1 low-confidence)', () => {
  // Source guard: showDialog must survive InvalidStateError the same way
  // fee-sheet.ts does, and must not strand an untracked dialog element.
  const src = readFileSync(new URL('../../app/src/staff/ui.ts', import.meta.url), 'utf8');
  assert.match(src, /try \{\s*\n\s*d\.showModal\(\);/, 'showDialog wraps showModal in try/catch');
  assert.match(src, /openDialogs\.delete\(d\);\s*\n\s*d\.remove\(\);/, 'a failed showModal removes the dialog from tracking and the DOM');
});

test('tooling waits for readiness instead of fixed settle sleeps (audit F2)', () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

  const shoot = read('../../tool/parity/shoot.mjs');
  // [data-list] (not bare [data-board], which is static mount HTML, and not
  // .kcol, which narrow tabs layout lacks): data-list only exists after
  // renderBoard paints a column/pane.
  assert.match(shoot, /ready: '\.kds \[data-board\] \[data-list\]'/, 'staff-kds names a paint-level readiness selector');
  assert.match(shoot, /if \(screen\.ready\) \{/, 'shoot polls the readiness selector instead of the fixed settle');

  const nav = read('../../tool/staff_nav_check.mjs');
  assert.match(nav, /screenshot \$\{screen\.nav\} paints before capture/, 'staff-nav waits for the screen root before capturing');
  assert.doesNotMatch(nav, /href: '\/staff\/kds\/', root: '\.kds \[data-board\] \.kcol'/, 'the KDS screenshot root must exist in the tabs layout too');

  const order = read('../../tool/parity/order_e2e.mjs');
  // Anchor negative checks so cleanup sleeps (e.g. the finally-block profile
  // teardown) don't trip them: the removed settles sat right after load and
  // right before the receipt read.
  assert.doesNotMatch(order, /await sleep\(500\);\n\n    \/\/ Type like a shopper/, 'order e2e no longer sleeps a fixed 500ms after load');
  assert.doesNotMatch(order, /await sleep\(1500\);/, 'order e2e no longer sleeps a fixed 1.5s after receipt');
  assert.match(order, /checkout form never rendered/, 'order e2e fails loudly when the form never renders');
  assert.match(order, /input\[name=name\]'\)\?\.value === 'Ana Reyes'/, 'order e2e waits for typed values before clicking CONFIRM');
  assert.match(order, /typeShopper/, 'order e2e re-types inside the wait loop so a late pageshow restore cannot clobber the inputs');
  assert.match(order, /checkout restore never painted/, 'order e2e waits for restore() to paint before typing');
  assert.match(order, /!document\.querySelector\('\[data-filled\]'\)\?\.hidden/, 'order e2e waits for the form to unhide, not mere element existence');
  assert.match(order, /!document\.querySelector\('\[data-receipt\]'\)\?\.hidden/, 'order e2e waits for the receipt to unhide before reading it');

  const staffE2e = read('../../tool/parity/staff_e2e.mjs');
  assert.match(staffE2e, /\\uE000-\\uF8FF/, 'staff e2e glyph regex uses explicit escapes');
  assert.doesNotMatch(staffE2e, /\[-\uF8FF\]/, 'staff e2e glyph regex has no literal private-use range');
});
