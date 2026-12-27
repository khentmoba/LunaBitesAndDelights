// Read-only production config & state inspector for lunaexpress.
// Lists Secret Manager secret names and enabled version counts (metadata only, never secret values),
// live Firestore ruleset release metadata + drift status against firestore.rules,
// live Firestore composite indexes, verifyStaff custom-token signing IAM readiness,
// Firebase Auth initialization status, and Firebase browser API key referrer coverage.
//
// From functions/:
//   npm run check:prod-config
const fs = require('node:fs');
const path = require('node:path');
const { accessToken, getJson, normalize, PROJECT_ID } = require('./check-firestore-rules-drift');

const RULES_PATH = path.resolve(__dirname, '../../firestore.rules');
const INDEXES_PATH = path.resolve(__dirname, '../../firestore.indexes.json');
const FIRESTORE_API = 'https://firestore.googleapis.com/v1';
const TOKEN_CREATOR_ROLE = 'roles/iam.serviceAccountTokenCreator';
const REQUIRED_WEB_REFERRERS = [
  'lunabitesanddelights.web.app/*',
  'lunabitesanddelights.firebaseapp.com/*',
];

async function postJson(url, token, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'x-goog-user-project': PROJECT_ID,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${url}\n${await res.text()}`);
  return res.json();
}

/** True when a Firestore field-metadata document reports a live TTL
 * override: the Admin API uses `ttlConfig: { state: 'ACTIVE' }`, while
 * older fixtures use the boolean `ttl`. Mirrors check-firestore-indexes-drift.js. */
function isTtlLive(field) {
  return field?.ttl === true || field?.ttlConfig?.state === 'ACTIVE';
}

function hasTokenCreatorRole(serviceAccountEmail, saPolicy, projectPolicy) {
  if (!serviceAccountEmail) return false;
  const member = `serviceAccount:${serviceAccountEmail}`;
  const policies = [saPolicy, projectPolicy];
  return policies.some((policy) =>
    (policy?.bindings || []).some(
      (b) => b.role === TOKEN_CREATOR_ROLE && Array.isArray(b.members) && b.members.includes(member),
    ),
  );
}

function normalizeReferrer(referrer) {
  return String(referrer || '').trim().toLowerCase().replace(/^https?:\/\//, '');
}

function findFirebaseBrowserKey(keys) {
  if (!Array.isArray(keys)) return null;
  return (
    keys.find((key) =>
      (key?.restrictions?.apiTargets || []).some((t) => t?.service === 'identitytoolkit.googleapis.com'),
    ) ||
    keys.find((key) => /browser key/i.test(key?.displayName || '')) ||
    null
  );
}

function missingRequiredReferrers(key, required = REQUIRED_WEB_REFERRERS) {
  const allowed = key?.restrictions?.browserKeyRestrictions?.allowedReferrers;
  // Absent/empty allowedReferrers means the browser key is unrestricted
  // (usable from any origin), NOT "nothing missing". Report both required
  // referrers as missing so the health check fails loudly instead of
  // showing canonical hosts as covered on an unrestricted key.
  if (!Array.isArray(allowed) || allowed.length === 0) return [...required];
  const normalized = new Set(allowed.map(normalizeReferrer));
  return required.filter((req) => !normalized.has(normalizeReferrer(req)));
}

async function getApiKeys(token) {
  const url = `https://apikeys.googleapis.com/v2/projects/${PROJECT_ID}/locations/global/keys`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${url}\n${await res.text()}`);
  const data = await res.json();
  return Array.isArray(data.keys) ? data.keys : [];
}

async function getFirebaseAuthConfig(token) {
  const url = `https://identitytoolkit.googleapis.com/admin/v2/projects/${PROJECT_ID}/config`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      'x-goog-user-project': PROJECT_ID,
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) return { initialized: false, authorizedDomains: [] };
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${url}\n${await res.text()}`);
  const data = await res.json();
  return {
    initialized: true,
    authorizedDomains: Array.isArray(data.authorizedDomains) ? data.authorizedDomains : [],
  };
}

async function main() {
  const token = await accessToken();

  // 1. Secret Manager metadata (names and enabled version numbers only)
  const secretsList = await getJson(
    `https://secretmanager.googleapis.com/v1/projects/${PROJECT_ID}/secrets`,
    token,
  );
  const secrets = [];
  for (const s of secretsList.secrets || []) {
    const shortName = s.name.split('/').pop();
    const vers = await getJson(
      `https://secretmanager.googleapis.com/v1/${s.name}/versions`,
      token,
    );
    const enabled = (vers.versions || [])
      .filter((v) => v.state === 'ENABLED')
      .map((v) => v.name.split('/').pop());
    secrets.push({ name: shortName, enabledVersions: enabled });
  }

  // 2. Live Firestore ruleset vs local firestore.rules
  const release = await getJson(
    `https://firebaserules.googleapis.com/v1/projects/${PROJECT_ID}/releases/cloud.firestore`,
    token,
  );
  const ruleset = await getJson(`https://firebaserules.googleapis.com/v1/${release.rulesetName}`, token);
  const liveFile =
    ruleset.source.files.find((f) => f.name === 'firestore.rules') || ruleset.source.files[0];
  const inSync = normalize(fs.readFileSync(RULES_PATH, 'utf8')) === normalize(liveFile.content);

  // 3. Live Firestore composite indexes + declared TTL overrides
  const idxList = await getJson(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/collectionGroups/-/indexes`,
    token,
  );
  // Strip the API-appended `__name__` field so live signatures match the
  // declared side's normalization (declaredFirestoreIndexes; cf.
  // check-firestore-indexes-drift.js indexSignature).
  const compositeIndexes = (idxList.indexes || []).map((i) => ({
    collectionGroup: i.name.split('/collectionGroups/')[1]?.split('/')[0] || '',
    state: i.state,
    fields: (i.fields || [])
      .filter((f) => f.fieldPath && f.fieldPath !== '__name__')
      .map((f) => `${f.fieldPath}:${f.order || f.arrayConfig || 'ASCENDING'}`),
  }));
  const { declaredIndexes, declaredTtl, issues: declaredIssues } = declaredFirestoreIndexes();
  const ttlOverrides = [];
  for (const { collectionGroup, fieldPath } of declaredTtl) {
    try {
      const field = await getJson(
        `${FIRESTORE_API}/projects/${PROJECT_ID}/databases/(default)/collectionGroups/${encodeURIComponent(collectionGroup)}/fields/${encodeURIComponent(fieldPath)}`,
        token,
      );
      ttlOverrides.push({ collectionGroup, fieldPath, ttl: isTtlLive(field) });
    } catch {
      ttlOverrides.push({ collectionGroup, fieldPath, ttl: false });
    }
  }

  // 4. verifyStaff custom-token signing IAM readiness (iam.serviceAccounts.signBlob)
  const verifyStaffFn = await getJson(
    `https://cloudfunctions.googleapis.com/v2/projects/${PROJECT_ID}/locations/us-central1/functions/verifyStaff`,
    token,
  );
  const serviceAccountEmail = verifyStaffFn.serviceConfig?.serviceAccountEmail || '';
  const [saPolicy, projectPolicy] = serviceAccountEmail
    ? await Promise.all([
        postJson(
          `https://iam.googleapis.com/v1/projects/${PROJECT_ID}/serviceAccounts/${encodeURIComponent(serviceAccountEmail)}:getIamPolicy`,
          token,
        ),
        postJson(
          `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT_ID}:getIamPolicy`,
          token,
        ),
      ])
    : [null, null];

  // 5. Firebase Auth initialization & Firebase browser API key referrer coverage
  const [firebaseAuth, apiKeys] = await Promise.all([
    getFirebaseAuthConfig(token),
    getApiKeys(token),
  ]);
  const browserKey = findFirebaseBrowserKey(apiKeys);
  const allowedReferrers = browserKey?.restrictions?.browserKeyRestrictions?.allowedReferrers || [];
  const missingReferrers = browserKey
    ? missingRequiredReferrers(browserKey)
    : [...REQUIRED_WEB_REFERRERS];

  const report = {
    projectId: PROJECT_ID,
    checkedAt: new Date().toISOString(),
    secretManager: secrets,
    firestoreRules: {
      rulesetName: release.rulesetName,
      updateTime: release.updateTime,
      matchesRepoFirestoreRules: inSync,
    },
    compositeIndexes,
    ttlOverrides,
    staffAuthSigning: {
      function: 'verifyStaff',
      serviceAccountEmail,
      hasTokenCreatorRole: hasTokenCreatorRole(serviceAccountEmail, saPolicy, projectPolicy),
    },
    firebaseAuth,
    firebaseWebApiKey: {
      present: Boolean(browserKey),
      uid: browserKey?.uid || null,
      displayName: browserKey?.displayName || null,
      allowedReferrers,
      missingRequiredReferrers: missingReferrers,
      allowsCanonicalHosts: Boolean(browserKey) && missingReferrers.length === 0,
    },
  };
  const health = evaluateProdConfigHealth(report, { declaredIndexes, declaredTtl, issues: declaredIssues });
  // Non-failing operator notes (e.g. the owner-gated PIN pepper, R-3) are
  // printed here, not inside the pure evaluator, so library/test callers of
  // evaluateProdConfigHealth never emit surprise stderr.
  for (const note of health.notes || []) {
    console.error(`NOTE  ${note}`);
  }
  console.log(JSON.stringify({ ...report, health }, null, 2));
  if (process.argv.includes('--strict') && !health.ok) {
    console.error(`Strict prod-config check failed:\n- ${health.issues.join('\n- ')}`);
    process.exitCode = 1;
  }
}

/** Declared composite indexes + TTL overrides from firestore.indexes.json.
 * Fails closed: an unreadable/unparseable declared file returns an `issues`
 * entry so the health check fails loudly instead of passing --strict with
 * the index/TTL assertions silently skipped. */
function declaredFirestoreIndexes(indexesPath = INDEXES_PATH) {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexesPath, 'utf8'));
    const declaredIndexes = (Array.isArray(parsed.indexes) ? parsed.indexes : []).map((idx) => ({
      collectionGroup: idx.collectionGroup || '',
      fields: (idx.fields || [])
        .filter((f) => f.fieldPath && f.fieldPath !== '__name__')
        .map((f) => `${f.fieldPath}:${f.order || f.arrayConfig || 'ASCENDING'}`),
    }));
    const declaredTtl = (Array.isArray(parsed.fieldOverrides) ? parsed.fieldOverrides : [])
      .filter((o) => o.ttl === true && o.collectionGroup)
      .map((o) => ({
        collectionGroup: o.collectionGroup,
        fieldPath: typeof o.fieldPath === 'string' && o.fieldPath ? o.fieldPath : 'expireAt',
      }));
    return { declaredIndexes, declaredTtl, issues: [] };
  } catch (err) {
    return {
      declaredIndexes: [],
      declaredTtl: [],
      issues: [`Declared Firestore indexes could not be read from ${indexesPath} (${err.message}) — index/TTL assertions skipped; failing closed`],
    };
  }
}

function indexKey(collectionGroup, fields) {
  // Strip the API-appended `__name__` field on both sides so a live index
  // carrying the auto field still matches its declared signature.
  const normalized = (fields || []).filter((f) => !f.startsWith('__name__:'));
  return `${collectionGroup}|${normalized.join(',')}`;
}

/**
 * Flags declared composite indexes that are missing in production or not yet
 * READY (CREATING), and declared TTL overrides that are not live (collections
 * written with `expireAt` keep growing instead of expiring). Only runs when
 * the caller supplies the declared set; legacy reports without one keep the
 * previous behavior.
 */
function evaluateFirestoreIndexHealth(report, declared) {
  const issues = [];
  if (!declared) return issues;
  issues.push(...(declared.issues || []));
  const liveByKey = new Map();
  for (const idx of report?.compositeIndexes || []) {
    liveByKey.set(indexKey(idx.collectionGroup, idx.fields), idx.state || 'READY');
  }
  for (const want of declared.declaredIndexes || []) {
    const key = indexKey(want.collectionGroup, want.fields);
    if (!liveByKey.has(key)) {
      issues.push(`Declared Firestore composite index ${want.collectionGroup} (${want.fields.join(', ')}) is missing in production — deploy with 'firebase deploy --only firestore:indexes'`);
    } else if (liveByKey.get(key) !== 'READY') {
      issues.push(`Declared Firestore composite index ${want.collectionGroup} (${want.fields.join(', ')}) is ${liveByKey.get(key)}, not READY`);
    }
  }
  const liveTtl = new Set(
    (report?.ttlOverrides || [])
      .filter((o) => o.ttl === true)
      .map((o) => `${o.collectionGroup}|${o.fieldPath || 'expireAt'}`),
  );
  for (const declaredTtl of declared.declaredTtl || []) {
    const collectionGroup = typeof declaredTtl === 'string' ? declaredTtl : declaredTtl.collectionGroup;
    const fieldPath = typeof declaredTtl === 'string' ? 'expireAt' : (declaredTtl.fieldPath || 'expireAt');
    if (!liveTtl.has(`${collectionGroup}|${fieldPath}`)) {
      issues.push(`Declared Firestore TTL override for ${collectionGroup}.${fieldPath} is not live in production — TTL-bearing docs will not be deleted; deploy with 'firebase deploy --only firestore:indexes'`);
    }
  }
  return issues;
}

/**
 * Bound secrets that must exist in Secret Manager with at least one ENABLED
 * version (DEPLOYMENT_STATE §1). An unsigned webhook probe cannot tell a
 * bound `PAYMONGO_WEBHOOK_SECRET` from a missing one (both 401), so the
 * strict health gate asserts presence metadata directly.
 *
 * `STAFF_PIN_PEPPER` is deliberately NOT in REQUIRED_SECRETS: it is declared
 * in code but not yet provisioned/bound (binding before provisioning fails
 * the auto-deploy via validateSecretVersions — DEPLOYMENT_STATE §1/§8). It
 * IS reported separately by evaluateStaffPinPepperHealth so the strict gate
 * stays honest about the unsalted-PIN-index exposure (audit R-3) without
 * failing on a known, owner-gated pending state from a code-only PR.
 */
const REQUIRED_SECRETS = [
  'TELEGRAM_TOKEN',
  'TELEGRAM_CHAT_ID',
  'PAYMONGO_SECRET_KEY',
  'PAYMONGO_WEBHOOK_SECRET',
  'GOOGLE_MAPS_API_KEY',
];

/**
 * Reports the staff PIN pepper state without failing the strict gate while
 * provisioning is owner-gated (see REQUIRED_SECRETS note). Returns a `notes`
 * entry when the pepper is missing/disabled so operators see the exposure;
 * an empty list once provisioned. The finding stays in the report until the
 * owner runs `firebase functions:secrets:set STAFF_PIN_PEPPER`, binds it on
 * verifyStaff/updateStaffPin, and deploys (DEPLOYMENT_STATE §8 step 4).
 */
function evaluateStaffPinPepperHealth(report) {
  const secrets = Array.isArray(report?.secretManager) ? report.secretManager : [];
  const byName = new Map(
    secrets.filter((s) => s && typeof s === 'object' && typeof s.name === 'string').map((s) => [s.name, s]),
  );
  const entry = byName.get('STAFF_PIN_PEPPER');
  if (!entry) {
    return ['STAFF_PIN_PEPPER is not provisioned in Secret Manager — staff PIN index serves the legacy unsalted SHA-256 (offline brute-force exposure, audit R-3). Owner-gated: provision with `firebase functions:secrets:set STAFF_PIN_PEPPER`, then bind `secrets: [staffPinPepper]` on verifyStaff/updateStaffPin and deploy (DEPLOYMENT_STATE §8 step 4).'];
  }
  if (!Array.isArray(entry.enabledVersions) || entry.enabledVersions.length === 0) {
    return ['STAFF_PIN_PEPPER exists but has no ENABLED version — staff PIN index still serves the legacy unsalted SHA-256 (audit R-3). Enable a version (DEPLOYMENT_STATE §8 step 4).'];
  }
  return [];
}

function evaluateSecretManagerHealth(report) {
  const issues = [];
  const secrets = Array.isArray(report?.secretManager) ? report.secretManager : [];
  // Skip malformed (non-object / nameless) entries instead of throwing or
  // keying on undefined; a required secret reachable only through a
  // malformed entry reads as missing (fail closed).
  const byName = new Map(
    secrets.filter((s) => s && typeof s === 'object' && typeof s.name === 'string').map((s) => [s.name, s]),
  );
  for (const name of REQUIRED_SECRETS) {
    const entry = byName.get(name);
    if (!entry) {
      issues.push(`Required secret ${name} is missing from Secret Manager — re-provision it (firebase functions:secrets:set ${name})`);
    } else if (!Array.isArray(entry.enabledVersions) || entry.enabledVersions.length === 0) {
      issues.push(`Required secret ${name} has no ENABLED version in Secret Manager — enable a version or re-provision it`);
    }
  }
  return issues;
}

function evaluateProdConfigHealth(report, declared) {
  const issues = [];
  if (!report?.firestoreRules?.matchesRepoFirestoreRules) {
    issues.push('Firestore rules in production do not match repo firestore.rules');
  }
  issues.push(...evaluateSecretManagerHealth(report));
  // Surface (do not fail on) the owner-gated PIN-pepper pending state so the
  // strict report stays honest about R-3 without blocking code-only PRs.
  // Returned as `notes`, never printed here: this evaluator must stay pure
  // for test/library callers; main() prints them.
  const notes = evaluateStaffPinPepperHealth(report);
  issues.push(...evaluateFirestoreIndexHealth(report, declared));
  if (!report?.staffAuthSigning?.hasTokenCreatorRole) {
    issues.push('verifyStaff runtime service account is missing roles/iam.serviceAccountTokenCreator');
  }
  if (!report?.firebaseAuth?.initialized) {
    issues.push('Firebase Auth Identity Platform config is not initialized');
  }
  if (!report?.firebaseWebApiKey?.allowsCanonicalHosts) {
    // An absent key also reports zero allowed referrers, so gate the
    // "unrestricted" wording on key presence; either way the check fails.
    if (report?.firebaseWebApiKey?.present === false) {
      issues.push(`Firebase browser API key not found (no key targeting identitytoolkit.googleapis.com); missing required referrers: ${(report?.firebaseWebApiKey?.missingRequiredReferrers || []).join(', ')}`);
    } else {
      const allowedCount = (report?.firebaseWebApiKey?.allowedReferrers || []).length;
      issues.push((allowedCount === 0
        ? 'Firebase browser API key has no browser-key referrer restrictions (unrestricted — usable from any origin); add the canonical hosts: '
        : 'Firebase browser API key missing required referrers: ') + (report?.firebaseWebApiKey?.missingRequiredReferrers || []).join(', '));
    }
  }
  return { ok: issues.length === 0, issues, notes };
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Could not inspect production config: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  REQUIRED_SECRETS,
  REQUIRED_WEB_REFERRERS,
  declaredFirestoreIndexes,
  evaluateFirestoreIndexHealth,
  evaluateProdConfigHealth,
  evaluateSecretManagerHealth,
  evaluateStaffPinPepperHealth,
  findFirebaseBrowserKey,
  hasTokenCreatorRole,
  isTtlLive,
  missingRequiredReferrers,
};
