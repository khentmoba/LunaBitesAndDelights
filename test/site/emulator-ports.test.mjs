import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rewriteEmulatorPorts } from '../../tool/parity/emulator_ports.mjs';

const ports = { auth: 9101, firestore: 8081, functions: 5009 };

test('rewriteEmulatorPorts rewrites URL-string endpoints (storefront note form)', () => {
  const url = 'http://127.0.0.1:5001/demo-lunaexpress/us-central1/submitFeedback';
  assert.equal(
    rewriteEmulatorPorts(url, ports),
    'http://127.0.0.1:5009/demo-lunaexpress/us-central1/submitFeedback',
  );
});

test('rewriteEmulatorPorts rewrites SDK connect-call forms', () => {
  assert.equal(rewriteEmulatorPorts("connectFunctionsEmulator(fns, '127.0.0.1',5001)", ports), "connectFunctionsEmulator(fns, '127.0.0.1',5009)");
  assert.equal(rewriteEmulatorPorts('connectFirestoreEmulator(db, "127.0.0.1",8080)', ports), 'connectFirestoreEmulator(db, "127.0.0.1",8081)');
  assert.equal(rewriteEmulatorPorts('connectAuthEmulator(auth, `http://127.0.0.1:9099`)', ports), 'connectAuthEmulator(auth, `http://127.0.0.1:9101`)');
  assert.equal(rewriteEmulatorPorts('connectFunctionsEmulator(fns, `127.0.0.1`,5001)', ports), 'connectFunctionsEmulator(fns, `127.0.0.1`,5009)');
});

test('rewriteEmulatorPorts is single-pass: a rewritten port is never rewritten again', () => {
  // functions port 8081 differs from firestore's baked-in 8080, but if the
  // functions rewrite landed on 8080 a chained replaceAll would corrupt it.
  const tricky = { auth: 9099, firestore: 8081, functions: 8080 };
  assert.equal(rewriteEmulatorPorts('http://127.0.0.1:5001/x', tricky), 'http://127.0.0.1:8080/x');
  // Default ports are a no-op rewrite.
  assert.equal(
    rewriteEmulatorPorts('http://127.0.0.1:5001/x http://127.0.0.1:8080/y', { auth: 9099, firestore: 8080, functions: 5001 }),
    'http://127.0.0.1:5001/x http://127.0.0.1:8080/y',
  );
});
