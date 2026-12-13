import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  isTerminalOrderStatus,
  mountReceiptStatus,
  SLOW_POLL_AFTER_SUCCESSES,
  SLOW_POLL_MS,
  statusCopy,
  statusStepIndex,
} from '../../app/src/kiosk/receipt-status.ts';
import { validReceipt } from '../../app/src/kiosk/handoff.ts';

test('statusStepIndex and isTerminalOrderStatus map all order statuses cleanly', () => {
  assert.equal(statusStepIndex('Pending'), 0);
  assert.equal(statusStepIndex('Preparing'), 1);
  assert.equal(statusStepIndex('Ready'), 2);
  assert.equal(statusStepIndex('Completed'), 2);
  assert.equal(statusStepIndex('Cancelled'), -1);

  assert.equal(isTerminalOrderStatus('Pending'), false);
  assert.equal(isTerminalOrderStatus('Preparing'), false);
  assert.equal(isTerminalOrderStatus('Ready'), false);
  assert.equal(isTerminalOrderStatus('Completed'), true);
  assert.equal(isTerminalOrderStatus('Cancelled'), true);

  assert.match(statusCopy('Ready', 'Delivery').headline, /rider/i);
  assert.match(statusCopy('Ready', 'Pickup').headline, /pickup/i);
});

test('validReceipt accepts optional docId and statusToken and rejects malformed tokens', () => {
  const base = {
    orderNumber: 'LU-261206-120000-ABC',
    customerName: 'Ana',
    customerAddress: 'Pickup',
    customerPhone: '09171234567',
    items: [{ name: 'Burger Patty', variant: '', price: 55, quantity: 1 }],
    total: 55,
    timeStr: '2026-12-06  12:00',
    isWalkIn: false,
    orderType: 'Pickup',
    telegramSent: true,
  };
  assert.equal(validReceipt(base), true);
  assert.equal(
    validReceipt({ ...base, docId: 'ord_123', statusToken: 'abcdef1234567890ABCDEF1234567890' }),
    true,
  );
  assert.equal(validReceipt({ ...base, docId: 'bad/id' }), false);
  assert.equal(validReceipt({ ...base, statusToken: 'short' }), false);
});

test('mountReceiptStatus polls getOrderStatus, updates progress, and stops on Completed', async () => {
  const dom = new JSDOM('<!doctype html><html><body><section id="root" hidden></section></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;

  try {
    const root = dom.window.document.getElementById('root');
    const responses = [
      { success: true, status: 'Preparing', updatedAtMs: 1_700_000_000_000 },
      { success: true, status: 'Completed', updatedAtMs: 1_700_000_060_000 },
    ];
    let calls = 0;

    const dispose = mountReceiptStatus(root, {
      docId: 'ord_123',
      statusToken: 'abcdef1234567890ABCDEF1234567890',
      orderType: 'Pickup',
      pollMs: 60_000,
      fetchStatus: async () => responses[Math.min(calls++, responses.length - 1)],
    });

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(root.hidden, false);
    assert.equal(calls, 1);
    assert.equal(root.querySelector('[data-track-title]').textContent, 'Preparing your order');
    assert.equal(root.querySelector('[data-step="1"]').classList.contains('is-current'), true);

    // Manual refresh advances to Completed and hides the refresh button.
    root.querySelector('[data-track-refresh]').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 2);
    assert.equal(root.querySelector('[data-track-title]').textContent, 'Order completed');
    assert.equal(root.classList.contains('is-done'), true);
    assert.equal(root.querySelector('[data-track-refresh]').hidden, true);

    dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test('B4: a stopped tracker hides the dead Refresh button on not-found', async () => {
  const dom = new JSDOM('<!doctype html><html><body><section id="root" hidden></section></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;

  try {
    const root = dom.window.document.getElementById('root');
    const dispose = mountReceiptStatus(root, {
      docId: 'ord_gone',
      statusToken: 'abcdef1234567890ABCDEF1234567890',
      orderType: 'Pickup',
      pollMs: 60_000,
      fetchStatus: async () => { throw { code: 'functions/not-found' }; },
    });

    await new Promise((r) => setTimeout(r, 10));
    const refresh = root.querySelector('[data-track-refresh]');
    // Status is still Pending (non-terminal), but polling stopped, so the
    // button would be enabled-looking yet inert. It must be hidden, not dead.
    assert.equal(refresh.hidden, true, 'stopped tracker must hide its dead Refresh button');
    assert.equal(refresh.disabled, true);

    dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test('PERF-3: receipt polling steps up to the slow interval after many successes', async () => {
  // JSDOM documents report `hidden: true` (prerender), which makes
  // mountReceiptStatus refuse to schedule polls — redefine visibility so
  // the poll loop runs the way it does on a visible receipt tab.
  // Fake timers drive the poll loop (D5): no real 30s wall-clock sleep.
  const dom = new JSDOM('<!doctype html><html><body><section id="root" hidden></section></body></html>');
  Object.defineProperty(dom.window.document, 'hidden', { value: false, configurable: true });
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;

  // Manual timer rig: capture the poller's setTimeout callbacks and fire
  // them on demand, advancing a virtual clock past the slow interval.
  const timers = new Map();
  let nextId = 1;
  let now = 0;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { fn, at: now + (ms ?? 0) });
    return id;
  };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const advance = async (ms) => {
    const target = now + ms;
    for (;;) {
      let earliestId = null;
      let earliestAt = Infinity;
      for (const [id, t] of timers) {
        if (t.at <= target && t.at < earliestAt) { earliestAt = t.at; earliestId = id; }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId);
      timers.delete(earliestId);
      now = entry.at;
      entry.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  };

  try {
    const root = dom.window.document.getElementById('root');
    let calls = 0;
    const dispose = mountReceiptStatus(root, {
      docId: 'ord_789',
      statusToken: 'abcdef1234567890ABCDEF1234567890',
      orderType: 'Pickup',
      pollMs: 5,
      fetchStatus: async () => {
        calls += 1;
        // D3: real getOrderStatus responses always carry a clock — the
        // stepped-up cadence must show alongside it, not only at 0.
        return { success: true, status: 'Preparing', updatedAtMs: 1_700_000_000_000 };
      },
    });
    await flushMicrotasks();
    assert.equal(calls, 1, 'mount polls immediately');

    // Base-rate phase: polls fire every `pollMs` until the slow threshold.
    await advance(5 * (SLOW_POLL_AFTER_SUCCESSES + 2));
    assert.ok(calls >= SLOW_POLL_AFTER_SUCCESSES, `expected >= ${SLOW_POLL_AFTER_SUCCESSES} polls, got ${calls}`);
    const callsAtThreshold = calls;
    assert.match(root.querySelector('[data-track-meta]').textContent, /every 30s/, 'cadence rides alongside the Updated clock (D3)');

    // Slow phase: advancing one slow interval yields at most a couple of
    // polls — the cadence stepped up from the 5ms base rate.
    await advance(SLOW_POLL_MS + 10);
    assert.ok(
      calls - callsAtThreshold <= 3,
      `expected at most a few polls in one slow interval, got ${calls - callsAtThreshold}`,
    );

    dispose();
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    globalThis.document = prevDoc;
  }
});

test('mountReceiptStatus does not fabricate an Updated clock when updatedAtMs is missing', async () => {
  const dom = new JSDOM('<!doctype html><html><body><section id="root" hidden></section></body></html>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;

  try {
    const root = dom.window.document.getElementById('root');
    const dispose = mountReceiptStatus(root, {
      docId: 'ord_456',
      statusToken: 'abcdef1234567890ABCDEF1234567890',
      orderType: 'Delivery',
      pollMs: 60_000,
      fetchStatus: async () => ({ success: true, status: 'Preparing', updatedAtMs: 0 }),
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(root.querySelector('[data-track-meta]').textContent, 'Auto-updates every 15s');
    dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});
