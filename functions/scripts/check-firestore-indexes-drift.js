// Fails when composite indexes in firestore.indexes.json are missing or not READY in production.
// Read-only: calls the Firestore Admin REST API and never deploys anything.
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

  const token = await accessToken();
  const liveRes = await getJson(
    `${API}/projects/${PROJECT_ID}/databases/(default)/collectionGroups/-/indexes`,
    token,
  );
  const { missing, notReady, extra } = diffCompositeIndexes(repoIndexes, liveRes.indexes || []);

  if (missing.length === 0 && notReady.length === 0) {
    console.log(`OK: all ${repoIndexes.length} composite index(es) in ${indexesPath} are READY in production.`);
    if (extra.length > 0) {
      console.log(`Note: ${extra.length} additional live composite index(es) exist in production: ${extra.join('; ')}`);
    }
    return;
  }

  console.error(`DRIFT: ${indexesPath} composite indexes are not all READY in production:`);
  for (const sig of missing) console.error(`- missing in production: ${sig}`);
  for (const item of notReady) console.error(`- not READY (${item.state}): ${item.signature}`);
  process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Could not compare composite indexes: ${err.message}`);
    process.exitCode = 2;
  });
}

module.exports = { diffCompositeIndexes, indexSignature };
