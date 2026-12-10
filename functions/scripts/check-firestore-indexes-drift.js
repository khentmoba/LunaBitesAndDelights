// Fails when composite indexes in firestore.indexes.json are missing or not READY in production.
// Also asserts the declared TTL fieldOverrides are live: the composite check
// alone stayed green while TTL deployment was unproven (DEPLOYMENT_STATE §8),
// so expireAt-bearing collections could grow unbounded behind a green drift
// gate. Read-only: calls the Firestore Admin REST API and never deploys.
//
// From functions/:
//   npm run check:indexes-drift                      # compares ../firestore.indexes.json
//   npm run check:indexes-drift -- --indexes <file>  # compares another file
const fs = require('node:fs');
const path = require('node:path');
const { accessToken, getJson, PROJECT_ID } = require('./check-firestore-rules-drift');

const DEFAULT_INDEXES = path.resolve(__dirname, '../../firestore.indexes.json');
const API = 'https://firestore.googleapis.com/v1';

function extractCollectionGroup(idx) {
  if (idx.collectionGroup) return idx.collectionGroup;
  if (typeof idx.name === 'string') {
    return idx.name.split('/collectionGroups/')[1]?.split('/')[0] || '';
  }
  return '';
}

function indexSignature(idx) {
  const collectionGroup = extractCollectionGroup(idx);
  const queryScope = idx.queryScope || 'COLLECTION';
  const fields = (idx.fields || [])
    .filter((f) => f.fieldPath && f.fieldPath !== '__name__')
    .map((f) => `${f.fieldPath}:${f.order || f.arrayConfig || 'ASCENDING'}`);
  return `${collectionGroup}|${queryScope}|${fields.join(',')}`;
}

/** Normalized `{collectionGroup}|{fieldPath}` signature for a TTL override. */
function ttlSignature(override) {
  return `${override.collectionGroup || ''}|${override.fieldPath || ''}`;
}

/**
 * Compares declared TTL fieldOverrides against the live field metadata
 * (from `collectionGroups/{group}/fields/{field}` responses). The Firestore
 * Admin API reports a deployed override as `ttlConfig: { state: 'ACTIVE' }`
 * (and an in-progress one as `CREATING`), not a boolean `ttl`. Pure: the
 * caller fetches one metadata document per declared override.
 */
function diffTtlOverrides(repoOverrides, liveFields) {
  const liveBySig = new Map();
  for (const live of liveFields || []) {
    liveBySig.set(ttlSignature(live), live.ttl === true || live.ttlConfig?.state === 'ACTIVE');
  }
  const missing = [];
  for (const repo of repoOverrides || []) {
    const sig = ttlSignature(repo);
    if (liveBySig.get(sig) !== true) missing.push(sig);
  }
  return { missing };
}

function diffCompositeIndexes(repoIndexes, liveIndexes) {
  const liveBySig = new Map();
  for (const live of liveIndexes || []) {
    const sig = indexSignature(live);
    if (!sig.endsWith('|')) {
      liveBySig.set(sig, live.state || 'READY');
    }
  }

  const missing = [];
  const notReady = [];
  const repoSigs = new Set();

  for (const repo of repoIndexes || []) {
    const sig = indexSignature(repo);
    repoSigs.add(sig);
    if (!liveBySig.has(sig)) {
      missing.push(sig);
    } else if (liveBySig.get(sig) !== 'READY') {
      notReady.push({ signature: sig, state: liveBySig.get(sig) });
    }
  }

  const extra = [...liveBySig.keys()].filter((sig) => !repoSigs.has(sig));
  return { missing, notReady, extra };
}

async function main() {
  const flag = process.argv.indexOf('--indexes');
  const indexesPath = flag === -1 ? DEFAULT_INDEXES : path.resolve(process.argv[flag + 1]);
  const parsed = JSON.parse(fs.readFileSync(indexesPath, 'utf8'));
  const repoIndexes = Array.isArray(parsed.indexes) ? parsed.indexes : [];
  const repoTtl = (Array.isArray(parsed.fieldOverrides) ? parsed.fieldOverrides : [])
    .filter((o) => o.ttl === true && o.collectionGroup && o.fieldPath);

  const token = await accessToken();
  const liveRes = await getJson(
    `${API}/projects/${PROJECT_ID}/databases/(default)/collectionGroups/-/indexes`,
    token,
  );
  const { missing, notReady, extra } = diffCompositeIndexes(repoIndexes, liveRes.indexes || []);

  // TTL overrides live outside the indexes list response; fetch each
  // declared field's metadata. An unreadable field counts as not-live
  // (fail closed) instead of skipping the assertion.
  const liveTtlFields = [];
  for (const override of repoTtl) {
    try {
      const field = await getJson(
        `${API}/projects/${PROJECT_ID}/databases/(default)/collectionGroups/${encodeURIComponent(override.collectionGroup)}/fields/${encodeURIComponent(override.fieldPath)}`,
        token,
      );
      liveTtlFields.push({ ...override, ttl: field?.ttl === true, ttlConfig: field?.ttlConfig });
    } catch {
      liveTtlFields.push({ ...override, ttl: false });
    }
  }
  const { missing: missingTtl } = diffTtlOverrides(repoTtl, liveTtlFields);

  if (missing.length === 0 && notReady.length === 0 && missingTtl.length === 0) {
    console.log(
      `OK: all ${repoIndexes.length} composite index(es) and ${repoTtl.length} TTL override(s) in ${indexesPath} are live in production.`,
    );
    if (extra.length > 0) {
      console.log(`Note: ${extra.length} additional live composite index(es) exist in production: ${extra.join('; ')}`);
    }
    return;
  }

  console.error(`DRIFT: ${indexesPath} composite indexes / TTL overrides are not all live in production:`);
  for (const sig of missing) console.error(`- missing in production: ${sig}`);
  for (const item of notReady) console.error(`- not READY (${item.state}): ${item.signature}`);
  for (const sig of missingTtl) console.error(`- TTL override not live in production: ${sig}`);
  process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Could not compare composite indexes: ${err.message}`);
    process.exitCode = 2;
  });
}

module.exports = { diffCompositeIndexes, diffTtlOverrides, indexSignature, ttlSignature };
