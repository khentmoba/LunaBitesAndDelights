import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  isTerminalOrderStatus,
  mountReceiptStatus,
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
