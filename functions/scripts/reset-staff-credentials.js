// Reset or bootstrap a staff account's password and/or PIN in Firestore.
//
// Usage:
//   cd functions && npm run build
//   STAFF_PASSWORD="..." STAFF_PIN="123456" node scripts/reset-staff-credentials.js --username admin --role admin
//   STAFF_PIN="654321" node scripts/reset-staff-credentials.js --username staff1
//
// Secrets are read from the environment ONLY (F12): a --password/--pin flag
// would land the secret in shell history and the process list.
//
// Auth: GOOGLE_APPLICATION_CREDENTIALS (service account) or gcloud ADC.
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { hashPasswordAsync } = require('../lib/util/security');
const { pinIndexDocId, pinIndexScanCandidates, findMatchingPinAccount, staffPinPepperFromEnv, fetchAllStaffAccountDocs, NEW_PIN_RE, isValidStaffUsername } = require('../lib/auth/verify_staff');

const PIN_INDEX_COLLECTION = 'staff_pin_index';

// Mirrors updateStaffPin's NEW_PIN_RE: new PINs are 6-8 digits so a 4-digit
// PIN set here cannot silently persist below the policy floor.
const PIN_RE = NEW_PIN_RE;

/**
 * The staff account already using `pin`, or null. PIN sign-in scans accounts
 * and signs in as the first match, so a PIN shared with another account can
 * hand a staffer the admin session. `updateStaffPin` enforces uniqueness; this
 * script is the other way credentials get set, so it must too.
 */
async function findPinOwner(db, pin, exceptUsername) {
  // Page through every staff account (bounded at 500, mirroring PIN login):
  // a single `.limit(50)` page could miss the account past the first 50
  // already using this PIN and set a duplicate. Narrow by fingerprint like
  // updateStaffPin (audit F4): fingerprinted docs with a different stored
  // fingerprint provably cannot hold this PIN, so only fingerprint-matching
  // (peppered or legacy) or never-fingerprinted accounts pay a scrypt
  // verify — and those run at bounded concurrency instead of serially.
  const pepper = staffPinPepperFromEnv();
  const pinFp = pinIndexDocId(pin, pepper);
  const legacyPinFp = pepper ? pinIndexDocId(pin) : pinFp;
  const docs = await fetchAllStaffAccountDocs(db, ['pinHash', 'pinFingerprint']);
  // Env-coupling rule (review D4 round 2): a stored pinFingerprint is the
  // fingerprint of that account's OWN PIN, so comparing it against the
  // target PIN's fingerprints cannot detect a pepper mismatch — different
  // PINs legitimately differ. Narrowing is sound only when this process
  // computes the same family production does: with the pepper set we
  // compute peppered + legacy fingerprints. Without it, a peppered
  // deployment's owners would fall outside the candidate set, so fall
  // back to verifying every pinHash (the pre-F4 sound scan; an ops
  // script can afford the serial-equivalent cost at bounded concurrency).
  const anyFingerprinted = docs.some((doc) => {
    const fp = doc.data().pinFingerprint;
    return typeof fp === 'string' && fp.length > 0;
  });
  const useNarrowing = Boolean(pepper) || !anyFingerprinted;
  const candidates = useNarrowing
    ? pinIndexScanCandidates(docs, pinFp, legacyPinFp)
      .filter((entry) => entry.id !== exceptUsername)
      .map((entry) => ({ id: entry.id, pinHash: entry.payload.data.pinHash, payload: entry.id }))
    : docs
      .filter((doc) => doc.id !== exceptUsername)
      .map((doc) => ({ id: doc.id, pinHash: doc.data().pinHash, payload: doc.id }));
  const hit = await findMatchingPinAccount(pin, candidates);
  return hit ? hit.entry.id : null;
}

const KNOWN_FLAGS = new Set(['--username', '--role']);

function parseArgs(argv) {
  for (const arg of argv) {
    if (arg === '--password' || arg === '--pin') {
      throw new Error(`${arg} is not accepted (secrets on the command line leak into shell history and the process list); set STAFF_PASSWORD / STAFF_PIN in the environment instead`);
    }
  }
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (KNOWN_FLAGS.has(arg)) {
      const value = argv[i + 1];
      // A flag without its value must fail loud: storing undefined would read
      // as "flag absent" and silently fall back to env credentials.
      if (value === undefined || value === '--username' || value === '--role') {
        throw new Error(`Missing value for ${arg}`);
      }
      out[arg.slice(2)] = value;
      i += 1;
    }
  }
  return out;
}

async function resetStaffCredentials(db, { username: rawUsername, role, password, pin }) {
  const username = typeof rawUsername === 'string' ? rawUsername.trim().toLowerCase() : '';
  if (!isValidStaffUsername(username)) {
    throw new Error('Invalid --username (must match /^[a-z0-9._-]{2,64}$/ after lowercasing, excluding ".", "..", and "__x__")');
  }
  if (role !== undefined && role !== 'admin' && role !== 'staff') {
    throw new Error('Invalid --role (must be "admin" or "staff")');
  }
  if (password !== undefined && (typeof password !== 'string' || password.length < 8)) {
    throw new Error('Invalid password (must be at least 8 characters)');
  }
  if (pin !== undefined && (typeof pin !== 'string' || !PIN_RE.test(pin))) {
    throw new Error('Invalid PIN (must be 6-8 digits)');
  }
  if (password === undefined && pin === undefined) {
    throw new Error('Provide at least one of STAFF_PASSWORD or STAFF_PIN in the environment');
  }
  if (pin !== undefined) {
    const owner = await findPinOwner(db, pin, username);
    if (owner) {
      throw new Error(`PIN is already used by staff account "${owner}"; choose a different PIN`);
    }
  }

  const now = Timestamp.now();
  const update = {
    username,
    updatedAt: now,
  };
  if (role !== undefined) update.role = role;
  if (password !== undefined) update.passwordHash = await hashPasswordAsync(password);
  const newPinFp = pin !== undefined ? pinIndexDocId(pin, staffPinPepperFromEnv()) : null;
  if (pin !== undefined) {
    update.pinHash = await hashPasswordAsync(pin);
    update.pinFingerprint = newPinFp;
  }

  const staffRef = db.collection('staff_accounts').doc(username);
  if (newPinFp && typeof db.runTransaction === 'function') {
    const newIndexRef = db.collection(PIN_INDEX_COLLECTION).doc(newPinFp);
    // findPinOwner already verified no other account holds this PIN, so the
    // transaction only re-checks index ownership and the owner's stored
    // pinFingerprint (no scrypt inside the transaction). A matching
    // fingerprint means the owner still holds this PIN: refuse. A mismatched
    // or missing fingerprint is a stale index entry to repair.
    await db.runTransaction(async (tx) => {
      const [existingSnap, existingIndexSnap] = await Promise.all([
        tx.get(staffRef),
        tx.get(newIndexRef),
      ]);
      if (existingIndexSnap.exists && existingIndexSnap.data()?.staffDocId !== username) {
        const ownerId = existingIndexSnap.data()?.staffDocId;
        if (typeof ownerId === 'string' && ownerId) {
          const ownerSnap = await tx.get(db.collection('staff_accounts').doc(ownerId));
          if (ownerSnap.exists) {
            const ownerData = ownerSnap.data() || {};
            const ownerFp = typeof ownerData.pinFingerprint === 'string' ? ownerData.pinFingerprint : '';
            if (ownerFp === newPinFp) {
              throw new Error(`PIN is already used by staff account "${ownerId}"; choose a different PIN`);
            }
            // Mirror updateStaffPin's guard (audit F4): a fingerprint-less
            // owner with a pinHash cannot be proven stale, so refuse rather
            // than steal the index and silently let two accounts share a
            // PIN. The owner clears it by logging in with PIN once (which
            // backfills the fingerprint) or by changing PIN.
            if (!ownerFp && ownerData.pinHash) {
              throw new Error(`PIN is already used by staff account "${ownerId}"; choose a different PIN`);
            }
          }
        }
      }
      const prevPinFp = existingSnap.exists && typeof existingSnap.data()?.pinFingerprint === 'string'
        ? existingSnap.data().pinFingerprint
        : '';
      tx.set(staffRef, update, { merge: true });
      tx.set(newIndexRef, { staffDocId: username, updatedAt: now });
      if (prevPinFp && prevPinFp !== newPinFp) {
        tx.delete(db.collection(PIN_INDEX_COLLECTION).doc(prevPinFp));
      }
    });
  } else {
    await staffRef.set(update, { merge: true });
  }
  return {
    username,
    role: role ?? null,
    passwordUpdated: password !== undefined,
    pinUpdated: pin !== undefined,
  };
}

module.exports = { resetStaffCredentials, parseArgs, findPinOwner };

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  // Env only (F12): argv secrets leak into shell history and the process list.
  const password = process.env.STAFF_PASSWORD;
  const pin = process.env.STAFF_PIN;
  if (!getApps().length) initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'lunaexpress' });
  resetStaffCredentials(getFirestore(), {
    username: args.username,
    role: args.role,
    password,
    pin,
  })
    .then((res) => {
      console.log(JSON.stringify(res));
      process.exit(0);
    })
    .catch((e) => {
      console.error(e.message || e);
      process.exit(1);
    });
}
