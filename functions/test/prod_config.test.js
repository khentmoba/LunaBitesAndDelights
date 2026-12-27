const test = require('node:test');
const assert = require('node:assert/strict');
const {
  declaredFirestoreIndexes,
  evaluateFirestoreIndexHealth,
  evaluateProdConfigHealth,
  evaluateSecretManagerHealth,
  evaluateStaffPinPepperHealth,
  findFirebaseBrowserKey,
  hasTokenCreatorRole,
  isTtlLive,
  missingRequiredReferrers,
} = require('../scripts/check-prod-config');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SA = '379163254734-compute@developer.gserviceaccount.com';

test('isTtlLive reads the Admin API ttlConfig shape, not just the boolean ttl (audit 2026-12-11)', () => {
  // Regression: main() read only `field?.ttl === true`, so a deployed TTL
  // override (reported as ttlConfig: { state: 'ACTIVE' }) read "not live"
  // forever and the strict gate could never pass (M-2). Mirrors the
  // check-firestore-indexes-drift.js fix from PR #187.
  assert.equal(isTtlLive({ ttlConfig: { state: 'ACTIVE' } }), true);
  assert.equal(isTtlLive({ ttl: true }), true);
  assert.equal(isTtlLive({ ttlConfig: { state: 'CREATING' } }), false);
  assert.equal(isTtlLive({ ttlConfig: { state: 'DELETING' } }), false);
  assert.equal(isTtlLive({}), false);
  assert.equal(isTtlLive(null), false);
  assert.equal(isTtlLive(undefined), false);
});

test('hasTokenCreatorRole returns false when neither SA nor project policy grants it', () => {
  const saPolicy = {
    bindings: [
      {
        role: 'roles/iam.serviceAccountUser',
        members: ['serviceAccount:github-action-1185900154@lunaexpress.iam.gserviceaccount.com'],
      },
    ],
  };
  const projectPolicy = {
    bindings: [
      {
        role: 'roles/editor',
        members: [`serviceAccount:${SA}`],
      },
      {
        role: 'roles/iam.serviceAccountTokenCreator',
        members: ['serviceAccount:firebase-adminsdk-fbsvc@lunaexpress.iam.gserviceaccount.com'],
      },
    ],
  };
  assert.equal(hasTokenCreatorRole(SA, saPolicy, projectPolicy), false);
});

test('hasTokenCreatorRole returns true when granted on the SA itself', () => {
  const saPolicy = {
    bindings: [
      {
        role: 'roles/iam.serviceAccountTokenCreator',
        members: [`serviceAccount:${SA}`],
      },
    ],
  };
  assert.equal(hasTokenCreatorRole(SA, saPolicy, { bindings: [] }), true);
});

test('hasTokenCreatorRole returns true when granted at the project level', () => {
  const projectPolicy = {
    bindings: [
      {
        role: 'roles/iam.serviceAccountTokenCreator',
        members: [`serviceAccount:${SA}`],
      },
    ],
  };
  assert.equal(hasTokenCreatorRole(SA, { bindings: [] }, projectPolicy), true);
});

test('hasTokenCreatorRole returns false for empty serviceAccountEmail', () => {
  assert.equal(hasTokenCreatorRole('', { bindings: [] }, { bindings: [] }), false);
});

test('findFirebaseBrowserKey picks the key targeting identitytoolkit.googleapis.com', () => {
  const keys = [
    {
      uid: 'maps-key',
      displayName: 'Google Maps JavaScript API',
      restrictions: { apiTargets: [{ service: 'maps-backend.googleapis.com' }] },
    },
    {
      uid: 'firebase-key',
      displayName: 'Browser key (auto created by Firebase)',
      restrictions: { apiTargets: [{ service: 'identitytoolkit.googleapis.com' }] },
    },
  ];
  assert.equal(findFirebaseBrowserKey(keys)?.uid, 'firebase-key');
});

test('missingRequiredReferrers flags missing canonical hosts when browser restrictions are set', () => {
  const key = {
    restrictions: {
      browserKeyRestrictions: {
        allowedReferrers: ['lunaexpress.web.app/*', 'localhost/*'],
      },
    },
  };
  assert.deepEqual(missingRequiredReferrers(key), [
    'lunabitesanddelights.web.app/*',
    'lunabitesanddelights.firebaseapp.com/*',
  ]);
});

test('missingRequiredReferrers accepts bare and scheme-prefixed canonical referrers', () => {
  const key = {
    restrictions: {
      browserKeyRestrictions: {
        allowedReferrers: [
          'https://lunabitesanddelights.web.app/*',
          'lunabitesanddelights.firebaseapp.com/*',
        ],
      },
    },
  };
  assert.deepEqual(missingRequiredReferrers(key), []);
});

test('missingRequiredReferrers treats an unrestricted key as missing both required referrers', () => {
  assert.deepEqual(missingRequiredReferrers({ restrictions: {} }), [
    'lunabitesanddelights.web.app/*',
    'lunabitesanddelights.firebaseapp.com/*',
  ]);
  assert.deepEqual(
    missingRequiredReferrers({ restrictions: { browserKeyRestrictions: { allowedReferrers: [] } } }),
    ['lunabitesanddelights.web.app/*', 'lunabitesanddelights.firebaseapp.com/*'],
  );
});

test('evaluateProdConfigHealth names a missing key instead of calling it unrestricted', () => {
  const base = {
    firestoreRules: { matchesRepoFirestoreRules: true },
    staffAuthSigning: { hasTokenCreatorRole: true },
    firebaseAuth: { initialized: true },
  };
  // Absent key: allowedReferrers defaults to [], which must not read as "unrestricted".
  const missingKey = evaluateProdConfigHealth({
    ...base,
    firebaseWebApiKey: {
      present: false,
      uid: null,
      allowedReferrers: [],
      missingRequiredReferrers: ['lunabitesanddelights.web.app/*', 'lunabitesanddelights.firebaseapp.com/*'],
      allowsCanonicalHosts: false,
    },
  });
  assert.equal(missingKey.ok, false);
  assert.match(missingKey.issues.join('\n'), /Firebase browser API key not found/);
  assert.doesNotMatch(missingKey.issues.join('\n'), /unrestricted/);

  // Present but unrestricted: the unrestricted wording still fires.
  const unrestricted = evaluateProdConfigHealth({
    ...base,
    firebaseWebApiKey: {
      present: true,
      uid: 'browser-key-uid',
      allowedReferrers: [],
      missingRequiredReferrers: ['lunabitesanddelights.web.app/*', 'lunabitesanddelights.firebaseapp.com/*'],
      allowsCanonicalHosts: false,
    },
  });
  assert.equal(unrestricted.ok, false);
  assert.match(unrestricted.issues.join('\n'), /no browser-key referrer restrictions \(unrestricted/);

  // Restricted but missing a host: plain missing-referrers wording.
  const restricted = evaluateProdConfigHealth({
    ...base,
    firebaseWebApiKey: {
      present: true,
      uid: 'browser-key-uid',
      allowedReferrers: ['lunabitesanddelights.web.app/*'],
      missingRequiredReferrers: ['lunabitesanddelights.firebaseapp.com/*'],
      allowsCanonicalHosts: false,
    },
  });
  assert.equal(restricted.ok, false);
  assert.match(restricted.issues.join('\n'), /missing required referrers: lunabitesanddelights\.firebaseapp\.com\/\*/);
});

test('evaluateProdConfigHealth flags missing composite indexes and TTL overrides declared in firestore.indexes.json', () => {
  const declaredIndexes = [
    { collectionGroup: 'customer_feedback', fields: ['status:ASCENDING', 'createdAt:DESCENDING'] },
    { collectionGroup: 'kds_orders', fields: ['status:ASCENDING', 'ts:DESCENDING'] },
  ];
  const declaredTtl = ['expenses', 'rate_limits', 'login_attempts'];
  const healthySecrets = [
    { name: 'TELEGRAM_TOKEN', enabledVersions: ['1'] },
    { name: 'TELEGRAM_CHAT_ID', enabledVersions: ['1'] },
    { name: 'PAYMONGO_SECRET_KEY', enabledVersions: ['1'] },
    { name: 'PAYMONGO_WEBHOOK_SECRET', enabledVersions: ['1'] },
    { name: 'GOOGLE_MAPS_API_KEY', enabledVersions: ['1'] },
  ];
  const base = {
    secretManager: healthySecrets,
    firestoreRules: { matchesRepoFirestoreRules: true },
    staffAuthSigning: { hasTokenCreatorRole: true },
    firebaseAuth: { initialized: true },
    firebaseWebApiKey: { present: true, allowsCanonicalHosts: true, allowedReferrers: ['lunabitesanddelights.web.app/*', 'lunabitesanddelights.firebaseapp.com/*'] },
  };

  // Healthy: every declared index is live. The live side includes the
  // API-appended `__name__:DESCENDING` field main() strips before matching;
  // the report-shape fixtures here model the post-strip live fields.
  const healthy = evaluateProdConfigHealth({
    ...base,
    compositeIndexes: [
      { collectionGroup: 'customer_feedback', state: 'READY', fields: ['status:ASCENDING', 'createdAt:DESCENDING', '__name__:DESCENDING'] },
      { collectionGroup: 'kds_orders', state: 'READY', fields: ['status:ASCENDING', 'ts:DESCENDING', '__name__:DESCENDING'] },
    ],
    ttlOverrides: declaredTtl.map((collectionGroup) => ({ collectionGroup, fieldPath: 'expireAt', ttl: true })),
  }, { declaredIndexes, declaredTtl });
  assert.equal(healthy.ok, true, `healthy report must pass: ${healthy.issues.join('; ')}`);

  // Missing composite + still-building composite both flag.
  const missing = evaluateProdConfigHealth({
    ...base,
    compositeIndexes: [
      { collectionGroup: 'kds_orders', state: 'CREATING', fields: ['status:ASCENDING', 'ts:DESCENDING'] },
    ],
    ttlOverrides: declaredTtl.map((collectionGroup) => ({ collectionGroup, fieldPath: 'expireAt', ttl: true })),
  }, { declaredIndexes, declaredTtl });
  assert.equal(missing.ok, false);
  assert.match(missing.issues.join('\n'), /customer_feedback/);
  assert.match(missing.issues.join('\n'), /kds_orders/);

  // Missing TTL overrides flag (collections grow unbounded without them).
  const missingTtl = evaluateProdConfigHealth({
    ...base,
    compositeIndexes: [
      { collectionGroup: 'customer_feedback', state: 'READY', fields: ['status:ASCENDING', 'createdAt:DESCENDING'] },
      { collectionGroup: 'kds_orders', state: 'READY', fields: ['status:ASCENDING', 'ts:DESCENDING'] },
    ],
    ttlOverrides: [{ collectionGroup: 'expenses', fieldPath: 'expireAt', ttl: true }],
  }, { declaredIndexes, declaredTtl });
  assert.equal(missingTtl.ok, false);
  assert.match(missingTtl.issues.join('\n'), /rate_limits/);
  assert.match(missingTtl.issues.join('\n'), /login_attempts/);

  // No declared set (legacy callers/tests) keeps the previous behavior.
  const legacy = evaluateProdConfigHealth({ ...base });
  assert.equal(legacy.ok, true);
});

test('declaredFirestoreIndexes preserves TTL fieldPath and health checks that field', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luna-indexes-'));
  const file = path.join(dir, 'firestore.indexes.json');
  fs.writeFileSync(file, JSON.stringify({
    indexes: [],
    fieldOverrides: [{ collectionGroup: 'sessions', fieldPath: 'purgeAt', ttl: true }],
  }));
  try {
    const declared = declaredFirestoreIndexes(file);
    assert.deepEqual(declared.declaredTtl, [{ collectionGroup: 'sessions', fieldPath: 'purgeAt' }]);
    const missing = evaluateFirestoreIndexHealth({
      ttlOverrides: [{ collectionGroup: 'sessions', fieldPath: 'expireAt', ttl: true }],
    }, declared);
    assert.ok(missing.some((issue) => /sessions\.purgeAt/.test(issue)), 'checks the declared fieldPath, not hardcoded expireAt');
    const live = evaluateFirestoreIndexHealth({
      ttlOverrides: [{ collectionGroup: 'sessions', fieldPath: 'purgeAt', ttl: true }],
    }, declared);
    assert.deepEqual(live, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateSecretManagerHealth flags missing or disabled required secrets (D1)', () => {
  const healthySecrets = [
    { name: 'TELEGRAM_TOKEN', enabledVersions: ['1'] },
    { name: 'TELEGRAM_CHAT_ID', enabledVersions: ['1', '2'] },
    { name: 'PAYMONGO_SECRET_KEY', enabledVersions: ['1'] },
    { name: 'PAYMONGO_WEBHOOK_SECRET', enabledVersions: ['1'] },
    { name: 'GOOGLE_MAPS_API_KEY', enabledVersions: ['1'] },
  ];
  assert.deepEqual(evaluateSecretManagerHealth({ secretManager: healthySecrets }), []);

  // Missing webhook secret (the M4 regression): the unsigned-probe 401
  // cannot see this; the metadata assertion must.
  const missingWebhook = evaluateSecretManagerHealth({
    secretManager: healthySecrets.filter((s) => s.name !== 'PAYMONGO_WEBHOOK_SECRET'),
  });
  assert.equal(missingWebhook.length, 1);
  assert.match(missingWebhook[0], /PAYMONGO_WEBHOOK_SECRET is missing/);

  // Present but no ENABLED version flags too.
  const disabled = evaluateSecretManagerHealth({
    secretManager: healthySecrets.map((s) => (
      s.name === 'PAYMONGO_WEBHOOK_SECRET' ? { ...s, enabledVersions: [] } : s
    )),
  });
  assert.equal(disabled.length, 1);
  assert.match(disabled[0], /PAYMONGO_WEBHOOK_SECRET has no ENABLED version/);

  // Empty/absent list fails closed rather than reading clean.
  assert.equal(evaluateSecretManagerHealth({ secretManager: [] }).length, 5);
  assert.equal(evaluateSecretManagerHealth({}).length, 5);

  // STAFF_PIN_PEPPER is deliberately not REQUIRED (declared, unprovisioned —
  // binding before provisioning fails the auto-deploy), but it must be
  // surfaced by the pepper-specific evaluator so the strict report stays
  // honest about the unsalted index exposure (audit R-3).
  assert.doesNotMatch(evaluateSecretManagerHealth({}).join('\n'), /STAFF_PIN_PEPPER/);
  const pepperMissing = evaluateStaffPinPepperHealth({ secretManager: [] });
  assert.equal(pepperMissing.length, 1);
  assert.match(pepperMissing[0], /STAFF_PIN_PEPPER is not provisioned/);
  assert.match(pepperMissing[0], /R-3/);
  const pepperDisabled = evaluateStaffPinPepperHealth({
    secretManager: [{ name: 'STAFF_PIN_PEPPER', enabledVersions: [] }],
  });
  assert.equal(pepperDisabled.length, 1);
  assert.match(pepperDisabled[0], /no ENABLED version/);
  assert.deepEqual(
    evaluateStaffPinPepperHealth({ secretManager: [{ name: 'STAFF_PIN_PEPPER', enabledVersions: ['1'] }] }),
    [],
    'provisioned + enabled pepper reports clean',
  );

  // Malformed shapes fail closed instead of reading healthy (D7): a string
  // `enabledVersions` is not an array, and a null entry must not throw.
  const stringVersions = evaluateSecretManagerHealth({
    secretManager: healthySecrets.map((s) => (
      s.name === 'PAYMONGO_WEBHOOK_SECRET' ? { ...s, enabledVersions: '1' } : s
    )),
  });
  assert.equal(stringVersions.length, 1);
  assert.match(stringVersions[0], /PAYMONGO_WEBHOOK_SECRET has no ENABLED version/);
  assert.equal(evaluateSecretManagerHealth({ secretManager: [null, {}, ...healthySecrets] }).length, 0);
});

test('evaluateProdConfigHealth folds secret issues into the strict gate (D1)', () => {
  const healthySecrets = [
    { name: 'TELEGRAM_TOKEN', enabledVersions: ['1'] },
    { name: 'TELEGRAM_CHAT_ID', enabledVersions: ['1'] },
    { name: 'PAYMONGO_SECRET_KEY', enabledVersions: ['1'] },
    { name: 'PAYMONGO_WEBHOOK_SECRET', enabledVersions: ['1'] },
    { name: 'GOOGLE_MAPS_API_KEY', enabledVersions: ['1'] },
  ];
  const base = {
    firestoreRules: { matchesRepoFirestoreRules: true },
    staffAuthSigning: { hasTokenCreatorRole: true },
    firebaseAuth: { initialized: true },
    firebaseWebApiKey: { present: true, allowsCanonicalHosts: true, allowedReferrers: ['lunabitesanddelights.web.app/*', 'lunabitesanddelights.firebaseapp.com/*'] },
  };
  const healthy = evaluateProdConfigHealth({ ...base, secretManager: healthySecrets });
  assert.equal(healthy.ok, true, `fully healthy report must pass: ${healthy.issues.join('; ')}`);
  // Pepper wiring (review N3): the healthy report carries the unprovisioned
  // pepper as a note (not an issue), so deleting the notes return in the
  // evaluator would fail here even though evaluateStaffPinPepperHealth
  // alone still passes.
  assert.equal(healthy.notes.length, 1);
  assert.match(healthy.notes[0], /STAFF_PIN_PEPPER is not provisioned/);
  const noSecrets = evaluateProdConfigHealth({ ...base, secretManager: [] });
  assert.equal(noSecrets.ok, false);
  assert.match(noSecrets.issues.join('\n'), /PAYMONGO_WEBHOOK_SECRET/);
});

test('evaluateProdConfigHealth distinguishes a missing browser key from an unrestricted one', () => {
  const base = {
    firestoreRules: { matchesRepoFirestoreRules: true },
    staffAuthSigning: { hasTokenCreatorRole: true },
    firebaseAuth: { initialized: true },
  };
  const missingKey = evaluateProdConfigHealth({
    ...base,
    firebaseWebApiKey: {
      present: false,
      allowedReferrers: [],
      missingRequiredReferrers: [
        'lunabitesanddelights.web.app/*',
        'lunabitesanddelights.firebaseapp.com/*',
      ],
      allowsCanonicalHosts: false,
    },
  });
  assert.equal(missingKey.ok, false);
  assert.match(missingKey.issues.join('\n'), /Firebase browser API key not found/);
  assert.doesNotMatch(missingKey.issues.join('\n'), /unrestricted/);

  const unrestricted = evaluateProdConfigHealth({
    ...base,
    firebaseWebApiKey: {
      present: true,
      allowedReferrers: [],
      missingRequiredReferrers: [
        'lunabitesanddelights.web.app/*',
        'lunabitesanddelights.firebaseapp.com/*',
      ],
      allowsCanonicalHosts: false,
    },
  });
  assert.equal(unrestricted.ok, false);
  assert.match(unrestricted.issues.join('\n'), /unrestricted/);
});
