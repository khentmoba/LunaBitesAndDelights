const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { diffCompositeIndexes, diffTtlOverrides, indexSignature, ttlSignature } = require('../scripts/check-firestore-indexes-drift');

test('firestore.indexes.json declares the audit-required composites with matching field orders', () => {
  const repo = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../firestore.indexes.json'), 'utf8'));
  const byGroup = new Map((repo.indexes ?? []).map((i) => [i.collectionGroup, i]));
  const fieldsOf = (group) => (byGroup.get(group)?.fields ?? []).map((f) => `${f.fieldPath}:${f.order}`);

  // F2: getPaymentExceptions filters status + orderBy lastSeenAt desc.
  assert.deepEqual(fieldsOf('paymentExceptions'), ['status:ASCENDING', 'lastSeenAt:DESCENDING']);
  // REL-01 (F4): KDS active-status query.
  assert.deepEqual(fieldsOf('kds_orders'), ['status:ASCENDING', 'ts:DESCENDING']);
  // R-03 (F4): unpaid-expiry sweep ordering.
  assert.deepEqual(fieldsOf('orders'), ['paymentStatus:ASCENDING', 'timestamp:ASCENDING']);
  // Pre-existing feedback index stays.
  assert.deepEqual(fieldsOf('customer_feedback'), ['status:ASCENDING', 'createdAt:DESCENDING']);
});

test('firestore.indexes.json declares TTL overrides for every expireAt-bearing collection', () => {
  const repo = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../firestore.indexes.json'), 'utf8'));
  const ttlGroups = new Set(
    (repo.fieldOverrides ?? []).filter((o) => o.ttl === true).map((o) => o.collectionGroup),
  );
  for (const group of ['stats_events', 'rate_limits', 'login_attempts', 'kds_orders', 'order_notifications', 'daily_reports_sent', 'paymentExceptions', 'customer_feedback']) {
    assert.ok(ttlGroups.has(group), `${group} declares a TTL override`);
  }
  for (const override of repo.fieldOverrides ?? []) {
    assert.equal(override.fieldPath, 'expireAt', `${override.collectionGroup} TTLs on expireAt`);
  }
});

test('diffTtlOverrides flags overrides that are not live (ttl !== true)', () => {
  const repo = [
    { collectionGroup: 'kds_orders', fieldPath: 'expireAt', ttl: true },
    { collectionGroup: 'customer_feedback', fieldPath: 'expireAt', ttl: true },
    { collectionGroup: 'rate_limits', fieldPath: 'expireAt', ttl: true },
  ];
  const live = [
    { collectionGroup: 'kds_orders', fieldPath: 'expireAt', ttl: true },
    { collectionGroup: 'customer_feedback', fieldPath: 'expireAt', ttl: false },
    // rate_limits metadata unreadable: the caller reports ttl:false.
    { collectionGroup: 'rate_limits', fieldPath: 'expireAt', ttl: false },
  ];
  assert.deepEqual(diffTtlOverrides(repo, live), {
    missing: ['customer_feedback|expireAt', 'rate_limits|expireAt'],
  });
  assert.equal(ttlSignature({ collectionGroup: 'kds_orders', fieldPath: 'expireAt' }), 'kds_orders|expireAt');
  assert.deepEqual(diffTtlOverrides(repo, repo.map((o) => ({ ...o, ttl: true }))), { missing: [] });
});

test('indexSignature normalizes collectionGroup and strips automatic __name__ field', () => {
  const repo = {
    collectionGroup: 'customer_feedback',
    queryScope: 'COLLECTION',
    fields: [
      { fieldPath: 'status', order: 'ASCENDING' },
      { fieldPath: 'createdAt', order: 'DESCENDING' },
    ],
  };
  const live = {
    name: 'projects/lunaexpress/databases/(default)/collectionGroups/customer_feedback/indexes/CICAgNjQ',
    queryScope: 'COLLECTION',
    state: 'READY',
    fields: [
      { fieldPath: 'status', order: 'ASCENDING' },
      { fieldPath: 'createdAt', order: 'DESCENDING' },
      { fieldPath: '__name__', order: 'DESCENDING' },
    ],
  };
  assert.equal(indexSignature(repo), indexSignature(live));
  assert.deepEqual(diffCompositeIndexes([repo], [live]), { missing: [], notReady: [], extra: [] });
});

test('diffCompositeIndexes flags missing and non-READY repo indexes and reports extra live indexes', () => {
  const repo = [
    {
      collectionGroup: 'customer_feedback',
      queryScope: 'COLLECTION',
      fields: [
        { fieldPath: 'status', order: 'ASCENDING' },
        { fieldPath: 'createdAt', order: 'DESCENDING' },
      ],
    },
    {
      collectionGroup: 'orders',
      queryScope: 'COLLECTION',
      fields: [
        { fieldPath: 'status', order: 'ASCENDING' },
        { fieldPath: 'timestamp', order: 'DESCENDING' },
      ],
    },
  ];
  const live = [
    {
      name: 'projects/lunaexpress/databases/(default)/collectionGroups/customer_feedback/indexes/1',
      queryScope: 'COLLECTION',
      state: 'CREATING',
      fields: [
        { fieldPath: 'status', order: 'ASCENDING' },
        { fieldPath: 'createdAt', order: 'DESCENDING' },
      ],
    },
    {
      name: 'projects/lunaexpress/databases/(default)/collectionGroups/legacy/indexes/2',
      queryScope: 'COLLECTION',
      state: 'READY',
      fields: [
        { fieldPath: 'a', order: 'ASCENDING' },
        { fieldPath: 'b', order: 'DESCENDING' },
      ],
    },
  ];

  const diff = diffCompositeIndexes(repo, live);
  assert.deepEqual(diff.missing, ['orders|COLLECTION|status:ASCENDING,timestamp:DESCENDING']);
  assert.deepEqual(diff.notReady, [
    { signature: 'customer_feedback|COLLECTION|status:ASCENDING,createdAt:DESCENDING', state: 'CREATING' },
  ]);
  assert.deepEqual(diff.extra, ['legacy|COLLECTION|a:ASCENDING,b:DESCENDING']);
});
