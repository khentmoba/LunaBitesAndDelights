// Revoke a staff member's live Firebase Auth sessions (audit A5).
//
// Staff tokens carry the `role` claim minted at login (createStaffToken);
// demoting or deleting a `staff_accounts` doc does not invalidate a live
// session's claim, and logout() is client-side signOut only. This operator
// script closes that gap: it calls Admin SDK `revokeRefreshTokens`, which
// invalidates every refresh token for the staff UID immediately, so the
// client cannot mint new ID tokens once the current one expires and its
// next getIdTokenResult() refresh fails (the session module then logs out).
// Enforcement (P1-3, 2026-12-11): `requireStaffAsync` in
// functions/src/util/security.ts now re-verifies the raw ID token with the
// revocation check enabled on every staff callable, so an already-minted
// token is rejected immediately after this script runs — not at ~1h
// expiry. Remaining honest limit: the `firestore.rules` half (the
// `kds_orders` live listener via `isStaff()`) still checks only uid + role
// until a coordinated rules deploy adds an `auth_time`/revocation guard
// (docs/DEPLOYMENT_STATE.md §8 A5) — a revoked tablet keeps its KDS read
// until token expiry, but every staff callable rejects it at once.
//
// Usage (dry run first, then apply):
//   cd functions && npm run build
//   node scripts/revoke-staff-session.js --username anna            # dry run
//   node scripts/revoke-staff-session.js --username anna --apply    # revoke
//
// Auth: GOOGLE_APPLICATION_CREDENTIALS (service account) or gcloud ADC.
// The service account must be able to manage users in project lunaexpress
// (the default compute service account already can via roles/firebaseauth.admin
// conventions used by verifyStaff's custom-token signing; see
// docs/DEPLOYMENT_STATE.md §5). Revoking is idempotent and succeeds on re-run.
const { initializeApp, getApps } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { staffAuthUid, isValidStaffUsername } = require('../lib/auth/verify_staff');

/** Parses CLI args; `--username` (or `--uid`) without a value fails loud. */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--username' || arg === '--uid') {
      const value = argv[i + 1];
      if (value === undefined || value === '--username' || value === '--uid' || value === '--apply') {
        throw new Error(`Missing value for ${arg}`);
      }
      out[arg.slice(2)] = value;
      i += 1;
    } else if (arg === '--apply') {
      out.apply = true;
    }
  }
  return out;
}

/**
 * Resolves the staff Auth UID for one account: an explicit `--uid` wins,
 * otherwise the username is validated and mapped through staffAuthUid so the
 * script can never revoke a customer or arbitrary UID by mistake.
 */
function resolveStaffUid({ username: rawUsername, uid }) {
  if (uid !== undefined) {
    const trimmed = uid.trim();
    if (!trimmed.startsWith('staff_')) {
      throw new Error('Refusing to revoke a non-staff UID; expected a `staff_…` UID or --username');
    }
    return trimmed;
  }
  const username = typeof rawUsername === 'string' ? rawUsername.trim().toLowerCase() : '';
  if (!isValidStaffUsername(username)) {
    throw new Error('Invalid --username (must match /^[a-z0-9._-]{2,64}$/ after lowercasing, excluding ".", "..", and "__x__")');
  }
  return staffAuthUid(username);
}

/**
 * Revokes (or, dry-run, reports) all refresh tokens for one staff UID.
 * `auth` is injectable for tests: it must expose `revokeRefreshTokens(uid)`.
 */
async function revokeStaffSession(auth, { username, uid, apply = false } = {}) {
  const targetUid = resolveStaffUid({ username, uid });
  if (!apply) {
    return { uid: targetUid, dryRun: true, revoked: false };
  }
  await auth.revokeRefreshTokens(targetUid);
  return { uid: targetUid, dryRun: false, revoked: true };
}

module.exports = { parseArgs, resolveStaffUid, revokeStaffSession };

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (!getApps().length) initializeApp({ projectId: process.env.GCLOUD_PROJECT || 'lunaexpress' });
  revokeStaffSession(getAuth(), args)
    .then((res) => {
      console.log(JSON.stringify(res));
      process.exit(0);
    })
    .catch((e) => {
      console.error(e.message || e);
      process.exit(1);
    });
}
