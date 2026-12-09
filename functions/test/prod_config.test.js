const test = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateProdConfigHealth,
  findFirebaseBrowserKey,
  hasTokenCreatorRole,
  missingRequiredReferrers,
} = require('../scripts/check-prod-config');

const SA = '379163254734-compute@developer.gserviceaccount.com';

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
  assert.match(missingKey.issues[0], /Firebase browser API key not found/);
  assert.doesNotMatch(missingKey.issues[0], /unrestricted/);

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
  assert.match(unrestricted.issues[0], /unrestricted/);
});
