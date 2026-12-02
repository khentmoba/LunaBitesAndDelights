// Read-only production config & state inspector for lunaexpress.
// Lists Secret Manager secret names and enabled version counts (metadata only, never secret values),
// live Firestore ruleset release metadata + drift status against firestore.rules,
// live Firestore composite indexes, and verifyStaff custom-token signing IAM readiness.
//
// From functions/:
//   npm run check:prod-config
const fs = require('node:fs');
const path = require('node:path');
const { accessToken, getJson, normalize, PROJECT_ID } = require('./check-firestore-rules-drift');

const RULES_PATH = path.resolve(__dirname, '../../firestore.rules');
const TOKEN_CREATOR_ROLE = 'roles/iam.serviceAccountTokenCreator';

async function postJson(url, token, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'x-goog-user-project': PROJECT_ID,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${url}\n${await res.text()}`);
  return res.json();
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

  // 3. Live Firestore composite indexes
  const idxList = await getJson(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/collectionGroups/-/indexes`,
    token,
  );
  const compositeIndexes = (idxList.indexes || []).map((i) => ({
    collectionGroup: i.name.split('/collectionGroups/')[1]?.split('/')[0] || '',
    state: i.state,
    fields: (i.fields || []).map((f) => `${f.fieldPath}:${f.order || f.arrayConfig}`),
  }));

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

  console.log(
    JSON.stringify(
      {
        projectId: PROJECT_ID,
        checkedAt: new Date().toISOString(),
        secretManager: secrets,
        firestoreRules: {
          rulesetName: release.rulesetName,
          updateTime: release.updateTime,
          matchesRepoFirestoreRules: inSync,
        },
        compositeIndexes,
        staffAuthSigning: {
          function: 'verifyStaff',
          serviceAccountEmail,
          hasTokenCreatorRole: hasTokenCreatorRole(serviceAccountEmail, saPolicy, projectPolicy),
        },
      },
      null,
      2,
    ),
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Could not inspect production config: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { hasTokenCreatorRole };
