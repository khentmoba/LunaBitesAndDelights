const test = require('node:test');
const assert = require('node:assert/strict');
const { diffCompositeIndexes, indexSignature } = require('../scripts/check-firestore-indexes-drift');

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
