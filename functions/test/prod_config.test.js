const test = require('node:test');
const assert = require('node:assert/strict');
const { hasTokenCreatorRole } = require('../scripts/check-prod-config');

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
