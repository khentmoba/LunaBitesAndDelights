import { onCall, HttpsError, CallableRequest } from 'firebase-functions/v2/https';
import { getFirestore, FieldValue, FieldPath, Firestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import * as logger from 'firebase-functions/logger';
import * as crypto from 'crypto';
import {
  cleanStr, checkRateLimit, recordLoginFailure, clearLoginAttempts,
  checkAndRecordWindowFailure, clientIpFromRequest, enforceFixedWindowRateLimit, releaseWindowSlot,
  hashPasswordAsync, verifyPasswordAsync, requireStaffAsync,
} from '../util/security';

const GENERIC_FAIL = 'Invalid username or password';
const GENERIC_PIN_FAIL = 'Invalid PIN. Please try again.';
const PIN_RE = /^[0-9]{4,8}$/;

// A staff username is a Firestore document ID under staff_accounts. The
// character class alone admits `.`, `..`, and `__x__`, none of which are
// legal document IDs (`doc('..')` throws `internal` instead of the generic
// auth failure), so every username validator shares this guard.
/** True when `username` is a syntactically valid staff_accounts document ID. */
export function isValidStaffUsername(username: string): boolean {
  return /^[a-z0-9._-]{2,64}$/.test(username)
    && username !== '.'
    && username !== '..'
    && !/^__.*__$/.test(username);
}
// New PINs must be 6-8 digits: a 4-digit PIN has only 10,000 possibilities,
// and the binding global failure budget still allows ~1,920 guesses/day
// across rotating IPs. Login keeps accepting legacy 4-5-digit PINs for now
// so existing staff are not locked out; they upgrade on their next PIN
// change. A successful legacy-length login emits a loud warn (below) so
// remaining legacy accounts stay visible ahead of a hard cutoff — the
// cutoff itself is an owner-timed migration, sequenced in
// DEPLOYMENT_STATE.md §8, not a code flip.
export const NEW_PIN_RE = /^[0-9]{6,8}$/;

/** True when a login PIN is legacy-length (<6 digits) and must still be accepted until the owner-timed cutoff. */
export function isLegacyLengthPin(pin: string): boolean {
  return pin.length < 6;
}

/**
 * Legacy-PIN sunset (audit H3): when `LUNA_LEGACY_PIN_CUTOFF` is set to a
 * YYYY-MM-DD date (PHT), PIN logins with <6 digits are rejected after it.
 * Unset = no cutoff (the current owner-timed state). The owner sets this once
 * every staff account has rotated, via Firebase params/environment — never in
 * code — so the date is auditable in the function configuration.
 */
export function legacyPinCutoffActive(now: Date = new Date(), env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env.LUNA_LEGACY_PIN_CUTOFF ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const cutoff = new Date(`${raw}T00:00:00+08:00`);
  return Number.isFinite(cutoff.getTime()) && now.getTime() >= cutoff.getTime();
}
export const MAX_PASSWORD_LENGTH = 200;

export function isValidPasswordInput(password: unknown): password is string {
  return typeof password === 'string' && password.length > 0 && password.length <= MAX_PASSWORD_LENGTH;
}

/** Validates a password without trimming so leading/trailing spaces match verifyPasswordLogin. */
export function parseCurrentPassword(raw: unknown): string {
  if (!isValidPasswordInput(raw)) {
    throw new HttpsError('invalid-argument', 'Missing or invalid currentPassword');
  }
  return raw;
}
const PIN_VERIFY_CONCURRENCY = 2;
const GLOBAL_PIN_FAIL_KEY = 'staff:pin_login:global';
const GLOBAL_PIN_FAIL_MAX = 20;
const GLOBAL_PIN_ATTEMPT_KEY = 'staff:pin_login:global_attempts';
// The failure budget above is the brute-force guard. This ceiling only bounds
// total volume (scrypt CPU per attempt), so it must sit far above real use:
// counting *successful* sign-ins against the same 20-attempt budget locked the
// whole team out of PIN sign-in partway through a busy shift.
const GLOBAL_PIN_ATTEMPT_MAX = 120;
const GLOBAL_PIN_WINDOW_MS = 15 * 60 * 1000;
export const GLOBAL_PIN_BUDGETS = {
  failMax: GLOBAL_PIN_FAIL_MAX,
  attemptMax: GLOBAL_PIN_ATTEMPT_MAX,
};
const PASSWORD_IP_RATE_MAX = 30;
const PASSWORD_IP_WINDOW_MS = 15 * 60 * 1000;
// Per-account failure budget across all IPs. At 20, anyone could lock a known
// username (e.g. `admin`) out of password sign-in with a handful of requests;
// the per-IP+user lockout (5 fails, checkRateLimit) and per-IP window (30/15min)
// already bound single-source guessing, so this global ceiling sits far above
// them — mirroring the PIN attempt-ceiling rationale above — while still
// bounding distributed guessing against one account.
const PASSWORD_USER_FAIL_MAX = 100;
const PASSWORD_USER_FAIL_WINDOW_MS = 15 * 60 * 1000;
const PIN_UPDATE_RATE_MAX = 10;
const PIN_UPDATE_WINDOW_MS = 15 * 60 * 1000;
const DUMMY_SCRYPT_HASH =
  'scrypt$00000000000000000000000000000000$0000000000000000000000000000000000000000000000000000000000000000';
// Bounded TTL: a warm instance must eventually re-check the collection so a
// partial/failed seed or a cleared staff_accounts collection can be repaired.
const SEED_CHECK_TTL_MS = 5 * 60 * 1000;
// Per-database seed-check cache (like loadMenuConfig in menu/overrides.ts):
// a module-global timestamp leaks visibility across databases in tests and
// multi-project tooling, hiding an empty collection on a second database.
const staffSeededAtByDb = new WeakMap<object, number>();
// Negative twin of the cache above: a "staff_accounts empty and seeding
// disabled" verdict. Without it, verifyStaff pays a Firestore read plus an
// error log BEFORE any login limiter can engage (ensureStaffSeeded runs
// first), so a flood into the degraded state costs a read per attempt and
// spams logs. Keyed per-db like the positive cache so tests/multi-project
// tooling cannot leak the verdict across databases.
const staffMisconfiguredAtByDb = new WeakMap<object, number>();
// P-5: single-flight for the seed check (mirrors loadMenuConfig in
// menu/overrides.ts). Concurrent cold callers on one warm instance share one
// in-flight check instead of each paying a limit(1) read before any limiter
// engages; the TTL caches above still collapse repeats after it settles.
const staffSeedInFlightByDb = new WeakMap<object, Promise<void>>();
// Short-TTL cache for the index-miss fallback scan: a wrong PIN matches no
// fingerprint but still pays a full staff_accounts read (up to
// STAFF_SCAN_MAX_ACCOUNTS docs) before the dummy scrypt, and the global
// attempt limiter only caps the count, not the read cost per attempt. The
// staff_pin_index fast path still bypasses the scan for enrolled accounts,
// so correctness never depends on this cache; it only collapses repeated
// misses onto one read per warm instance for ~30s.
const STAFF_SCAN_CACHE_TTL_MS = 30_000;
const staffScanCacheByDb = new WeakMap<object, {
  attemptedAt: number;
  docs: FirebaseFirestore.QueryDocumentSnapshot[];
}>();

/** Invalidates the cached index-miss scan; called in-process whenever a PIN changes. */
export function invalidateStaffScanCache(db: Firestore): void {
  staffScanCacheByDb.delete(db);
}

const PIN_INDEX_COLLECTION = 'staff_pin_index';

// PIN verification falls back to scanning staff_accounts. A single `.limit(50)`
// page silently dropped every account past the first 50 returned: those
// accounts could never PIN-login (so they never backfilled a staff_pin_index
// entry) and updateStaffPin could hand their PIN to someone else. Page by
// document ID up to a generous bound instead.
export const STAFF_SCAN_PAGE_SIZE = 50;
export const STAFF_SCAN_MAX_ACCOUNTS = 500;

/** Reads staff_accounts in document-ID order, paging until exhausted or the bound. */
export async function fetchAllStaffAccountDocs(
  db: Firestore,
  fields: readonly string[],
): Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  const docs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  while (docs.length < STAFF_SCAN_MAX_ACCOUNTS) {
    let query = db.collection('staff_accounts')
      .select(...fields)
      .orderBy(FieldPath.documentId())
      .limit(Math.min(STAFF_SCAN_PAGE_SIZE, STAFF_SCAN_MAX_ACCOUNTS - docs.length));
    if (cursor) query = query.startAfter(cursor);
    const snap = await query.get();
    if (snap.empty) break;
    docs.push(...snap.docs);
    cursor = snap.docs[snap.docs.length - 1];
    if (snap.docs.length < STAFF_SCAN_PAGE_SIZE) break;
  }
  // Accounts past the bound are invisible to PIN login and to updateStaffPin's
  // conflict check, so hitting it must be loud instead of silent.
  if (docs.length >= STAFF_SCAN_MAX_ACCOUNTS) {
    logger.error(
      `staff_accounts scan stopped at the ${STAFF_SCAN_MAX_ACCOUNTS}-account bound; accounts beyond it cannot PIN-login`,
    );
  }
  return docs;
}

/**
 * Deterministic PIN fingerprint for O(1) lookup and atomic uniqueness.
 * With a server pepper this is HMAC-SHA256(pepper, pin): the document ID in
 * `staff_pin_index` then no longer yields the PIN to offline brute force over
 * the ≤10⁸ space. Without one it stays the legacy unsalted SHA-256 so existing
 * deployments keep working until the pepper secret is provisioned and bound
 * (see docs/DEPLOYMENT_STATE.md) — then logins backfill peppered doc IDs and
 * delete the legacy ones.
 */
export function pinIndexDocId(pin: string, pepper?: string): string {
  if (pepper) {
    return crypto.createHmac('sha256', pepper).update(`luna-staff-pin-v1:${pin}`).digest('hex');
  }
  return crypto.createHash('sha256').update(`luna-staff-pin-v1:${pin}`).digest('hex');
}

/** The PIN pepper from `STAFF_PIN_PEPPER`, or undefined when not provisioned. */
export function staffPinPepperFromEnv(env: Record<string, string | undefined> = process.env): string | undefined {
  const pepper = env.STAFF_PIN_PEPPER?.trim();
  return pepper ? pepper : undefined;
}

export interface PinAccountEntry<T = any> {
  id: string;
  pinHash?: unknown;
  payload: T;
}

/** Verifies a PIN against candidate staff accounts with bounded concurrency. */
export async function findMatchingPinAccount<T>(
  pin: string,
  entries: readonly PinAccountEntry<T>[],
  verify: (pin: string, hash: string) => Promise<'ok' | 'ok-legacy' | 'bad'> = verifyPasswordAsync,
  concurrency = PIN_VERIFY_CONCURRENCY,
): Promise<{ entry: PinAccountEntry<T>; result: 'ok' | 'ok-legacy' } | null> {
  const candidates = entries.filter((e) => typeof e.pinHash === 'string' && e.pinHash.length > 0);
  const step = Math.max(1, concurrency);
  for (let i = 0; i < candidates.length; i += step) {
    const batch = candidates.slice(i, i + step);
    const results = await Promise.all(
      batch.map(async (entry) => ({ entry, result: await verify(pin, entry.pinHash as string) })),
    );
    const hit = results.find((r) => r.result !== 'bad');
    if (hit) return { entry: hit.entry, result: hit.result as 'ok' | 'ok-legacy' };
  }
  return null;
}

/**
 * Queries staff_accounts by stored `pinFingerprint` (single-field index) so a
 * PIN attempt only reads accounts whose fingerprint matches the attempted
 * PIN. Returns null when the database handle lacks `where` (minimal test
 * fakes), letting callers fall back to the bounded scan.
 */
async function fetchStaffAccountsByPinFingerprint(
  db: Firestore,
  fingerprints: readonly string[],
): Promise<FirebaseFirestore.QueryDocumentSnapshot[] | null> {
  const col = db.collection('staff_accounts') as FirebaseFirestore.CollectionReference & {
    where?: (field: string, op: string, value: string) => FirebaseFirestore.Query;
  };
  if (typeof col.where !== 'function') return null;
  const wanted = [...new Set(fingerprints.filter((fp) => typeof fp === 'string' && fp.length > 0))];
  if (wanted.length === 0) return [];
  const out: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  const seen = new Set<string>();
  for (const fp of wanted) {
    let query = col.where('pinFingerprint', '==', fp);
    if (typeof query.select === 'function') {
      query = query.select('pinHash', 'username', 'role', 'pinFingerprint');
    }
    const snap = await query.get();
    for (const doc of snap.docs) {
      if (seen.has(doc.id)) continue;
      // Guard against minimal fakes whose where() ignores the filter.
      if (doc.data()?.pinFingerprint !== fp) continue;
      seen.add(doc.id);
      out.push(doc);
    }
  }
  return out;
}

/**
 * True when every staff account carries a non-empty `pinFingerprint`, so no
 * legacy (never-fingerprinted) account can exist and the bounded collection
 * scan can be skipped. Uses count aggregations (cheap) and fails closed to
 * false when the handle lacks them.
 */
async function allStaffAccountsFingerprinted(db: Firestore): Promise<boolean> {
  const col = db.collection('staff_accounts') as FirebaseFirestore.CollectionReference & {
    where?: (field: string, op: string, value: string) => FirebaseFirestore.Query;
    count?: () => { get(): Promise<{ data(): { count?: number } }> };
  };
  if (typeof col.where !== 'function' || typeof col.count !== 'function') return false;
  try {
    // Fingerprinted count first, then total: a legacy account added between
    // the two queries raises total without raising fp, so the check fails
    // closed to the legacy scan instead of skipping it.
    const fpAgg = await col.where('pinFingerprint', '>', '').count().get();
    const totalAgg = await col.count().get();
    const fp = Number(fpAgg?.data?.()?.count);
    const total = Number(totalAgg?.data?.()?.count);
    return Number.isFinite(total) && Number.isFinite(fp) && total > 0 && fp >= total;
  } catch {
    return false;
  }
}

/**
 * Fallback-scan candidates for an index-miss PIN login, narrowed by stored
 * fingerprint. Returns only accounts that could possibly hold `pinFp`:
 * fingerprinted docs whose fingerprint equals the attempted PIN's (peppered
 * or legacy) fingerprint, plus never-fingerprinted docs that cannot be
 * narrowed. An empty result means the collection is fully fingerprinted and
 * this PIN belongs to nobody — callers run one dummy verify instead of
 * scanning. `docs` are `staff_accounts` snapshots carrying `pinFingerprint`.
 */
export function pinIndexScanCandidates(
  docs: readonly FirebaseFirestore.QueryDocumentSnapshot[],
  pinFp: string,
  legacyPinFp: string,
): PinAccountEntry<{ id: string; docRef: FirebaseFirestore.DocumentReference; data: Record<string, any> }>[] {
  const out: PinAccountEntry<{ id: string; docRef: FirebaseFirestore.DocumentReference; data: Record<string, any> }>[] = [];
  for (const doc of docs) {
    const d = doc.data();
    const fp = typeof d.pinFingerprint === 'string' ? d.pinFingerprint : '';
    if (fp === pinFp || fp === legacyPinFp || fp.length === 0) {
      out.push({ id: doc.id, pinHash: d.pinHash, payload: { id: doc.id, docRef: doc.ref, data: d } });
    }
  }
  return out;
}

/**
 * Re-reads the matched account doc after a scan-cache hit. Returns stale=true
 * when the doc is gone or its pinHash rotated during the TTL window (a PIN
 * change on another instance invalidates only its own cache); otherwise
 * returns the fresh data so downstream token minting uses the current
 * role/username instead of the cached snapshot's. Exported for tests.
 */
export async function pinAccountHashStale<T extends { docRef: FirebaseFirestore.DocumentReference; data: Record<string, any> }>(
  payload: T,
): Promise<{ stale: boolean; data?: Record<string, any> }> {
  const fresh = await payload.docRef.get();
  if (!fresh.exists) return { stale: true };
  const data = fresh.data()!;
  if (data.pinHash !== payload.data.pinHash) return { stale: true };
  return { stale: false, data };
}

/**
 * Ensures staff_accounts is non-empty. Auto-seeding with random unknown
 * credentials is gated behind `LUNA_SEED_STAFF_ACCOUNTS=1`: without the flag
 * an accidentally cleared collection fails loud (`internal`) instead of
 * silently bricking every login with plausible accounts nobody can sign
 * into. Set real credentials afterwards with
 * functions/scripts/reset-staff-credentials.js.
 */
export async function ensureStaffSeeded(db: Firestore): Promise<void> {
  // Negative cache first: a fresh "empty and unseedable" verdict throws
  // without touching Firestore or logging again (see the map declaration).
  const misconfiguredAt = staffMisconfiguredAtByDb.get(db) ?? 0;
  if (misconfiguredAt && Date.now() - misconfiguredAt < SEED_CHECK_TTL_MS) {
    throw new HttpsError('internal', 'Server misconfigured');
  }
  const seededAt = staffSeededAtByDb.get(db) ?? 0;
  if (seededAt && Date.now() - seededAt < SEED_CHECK_TTL_MS) return;
  // P-5 single-flight: concurrent cold callers share one in-flight check
  // (mirrors loadMenuConfig). The throw-on-misconfigured path propagates to
  // every waiter, which is correct: they all face the same verdict.
  const pending = staffSeedInFlightByDb.get(db);
  if (pending) return pending;
  const check = (async (): Promise<void> => {
    if (!(await db.collection('staff_accounts').limit(1).get()).empty) {
      staffSeededAtByDb.set(db, Date.now());
      staffMisconfiguredAtByDb.delete(db);
      return;
    }
    if ((process.env.LUNA_SEED_STAFF_ACCOUNTS || '').trim() !== '1') {
      // Negative-cache for the same TTL as the positive verdict: a warm
      // instance in this degraded state then rejects with zero reads and no
      // repeated error logs. An operator who provisions accounts (or sets the
      // seed flag) recovers within SEED_CHECK_TTL_MS, exactly like a cleared
      // collection.
      staffMisconfiguredAtByDb.set(db, Date.now());
      logger.error('staff_accounts is empty and LUNA_SEED_STAFF_ACCOUNTS is not set; refusing to auto-seed random credentials. Provision accounts with functions/scripts/reset-staff-credentials.js.');
      throw new HttpsError('internal', 'Server misconfigured');
    }
    const mk = () => crypto.randomBytes(9).toString('base64url');
    const mkPin = () => String(crypto.randomInt(100000, 1000000));
    const seeds = [
      { username: 'admin', role: 'admin', pin: mkPin() },
      { username: 'staff1', role: 'staff', pin: mkPin() },
    ];
    const batch = db.batch();
    for (const s of seeds) {
      const pw = mk();
      const [passwordHash, pinHash] = await Promise.all([
        hashPasswordAsync(pw),
        hashPasswordAsync(s.pin),
      ]);
      batch.create(db.collection('staff_accounts').doc(s.username), {
        username: s.username,
        role: s.role,
        passwordHash,
        pinHash,
        createdAt: new Date(),
      });
      logger.error(`SEEDED staff account ${s.username} (role: ${s.role}) with random unknown credentials; logins stay dead until functions/scripts/reset-staff-credentials.js sets real ones`);
    }
    try {
      await batch.commit();
    } catch (err: any) {
      if (err?.code !== 6 && err?.code !== 'already-exists') throw err;
    }
    staffSeededAtByDb.set(db, Date.now());
    staffMisconfiguredAtByDb.delete(db);
  })();
  staffSeedInFlightByDb.set(db, check);
  try {
    await check;
  } finally {
    if (staffSeedInFlightByDb.get(db) === check) {
      staffSeedInFlightByDb.delete(db);
    }
  }
}

/** Mints the Firebase Auth UID for a staff_accounts document ID so updateStaffPin resolves the same doc. */
export function staffAuthUid(docId: string): string {
  return `staff_${docId}`;
}

/** Extracts and validates the staff_accounts document ID from a Firebase Auth UID. */
export function staffDocIdFromUid(uid: string): string {
  if (!uid.startsWith('staff_')) {
    throw new HttpsError('permission-denied', 'Invalid staff account');
  }
  const docId = uid.slice('staff_'.length);
  if (docId === '.' || docId === '..' || /^__.*__$/.test(docId) || !/^[A-Za-z0-9._-]{2,64}$/.test(docId)) {
    throw new HttpsError('permission-denied', 'Invalid staff account');
  }
  return docId;
}

async function createStaffToken(docId: string, rawRole: unknown) {
  const role = rawRole === 'admin' ? 'admin' : 'staff';
  const customToken = await getAuth().createCustomToken(staffAuthUid(docId), { role });
  return { role, customToken };
}

async function verifyPinLogin(db: Firestore, request: CallableRequest, pin: string) {
  if (!PIN_RE.test(pin)) {
    throw new HttpsError('invalid-argument', GENERIC_PIN_FAIL);
  }
  // H3: hard sunset for legacy 4-5 digit PINs once the owner sets the cutoff
  // (see legacyPinCutoffActive). Until then legacy PINs log in and the success
  // path below warns loudly + flags isLegacyPin so the client prompts a change.
  if (isLegacyLengthPin(pin) && legacyPinCutoffActive()) {
    logger.warn('Staff PIN login rejected: legacy <6-digit PIN after the LUNA_LEGACY_PIN_CUTOFF date');
    throw new HttpsError('invalid-argument', GENERIC_PIN_FAIL);
  }
  const clientIp = clientIpFromRequest(request.rawRequest);
  // No derivable IP (mis-proxied traffic): skip the per-IP lockout pair and
  // rely on the global attempt/failure budgets below. A shared shop-wide
  // bucket would let five bad PINs from anyone lock the whole shop out of
  // PIN sign-in for 15 minutes without adding protection beyond those
  // budgets. When an IP exists the per-IP lockout behaves exactly as before.
  const pinRateKey = clientIp ? `staff:pin_login:${clientIp}` : null;
  if (pinRateKey) await checkRateLimit(pinRateKey);
  // The attempt limiter runs first: a request it rejects never reached
  // verification, so it must not burn one of the 20 failure slots.
  await enforceFixedWindowRateLimit(
    GLOBAL_PIN_ATTEMPT_KEY,
    GLOBAL_PIN_ATTEMPT_MAX,
    GLOBAL_PIN_WINDOW_MS,
    'Too many PIN login attempts. Please try again later.',
  );
  // Reserve a global failure slot *before* verifying: checking a counter and
  // incrementing it after the fact lets a concurrent burst all pass the check.
  // A correct PIN refunds its own slot below; earlier failures stay counted.
  const reservedWindowStart = await checkAndRecordWindowFailure(
    GLOBAL_PIN_FAIL_KEY,
    GLOBAL_PIN_FAIL_MAX,
    GLOBAL_PIN_WINDOW_MS,
    'Too many failed PIN attempts. Please sign in with username and password.',
  );
  // From here the failure slot is reserved. Any unexpected throw before a
  // verdict (transient Firestore error, token-mint failure) must refund it:
  // an infrastructure flake is not a bad PIN and must not lock the whole
  // team out of PIN login for the window. The flag makes the refund
  // idempotent — the success path refunds inside its Promise.all, and a
  // throw from a sibling (e.g. token mint) must not refund twice.
  let slotRefunded = false;
  // Release the reservation exactly once (single-shot flag above). Both the
  // success path and the throw path refund the same live-window slot — there
  // is no separate "uncapped" variant (releaseWindowSlotIfCurrent is an alias
  // of releaseWindowSlot; see util/security.ts) — and only the window the slot
  // was charged in: a success landing after rollover must not decrement the
  // fresh window. The throw path refunds for the same reason: an
  // infrastructure flake must not burn the shared budget (global budget 20)
  // even in a contested window.
  const releaseReservedSlot = async (): Promise<void> => {
    if (slotRefunded) return;
    slotRefunded = true;
    await releaseWindowSlot(GLOBAL_PIN_FAIL_KEY, GLOBAL_PIN_WINDOW_MS, reservedWindowStart).catch((err) => {
      // Best-effort refund: non-fatal, but logged so a stuck slot is visible (D5).
      logger.warn('Failed to refund reserved PIN login slot', err);
    });
  };
  const refundReservedSlot = (): Promise<void> => releaseReservedSlot();
  try {
    return await verifyPinLoginReserved(db, request, pin, pinRateKey, refundReservedSlot);
  } catch (err) {
    await releaseReservedSlot();
    throw err;
  }
}

async function verifyPinLoginReserved(
  db: Firestore,
  request: CallableRequest,
  pin: string,
  pinRateKey: string | null,
  refundReservedSlot: () => Promise<void>,
) {
  const pepper = staffPinPepperFromEnv();
  const pinFp = pinIndexDocId(pin, pepper);
  const legacyPinFp = pepper ? pinIndexDocId(pin) : pinFp;
  let match: { entry: PinAccountEntry<{ id: string; docRef: FirebaseFirestore.DocumentReference; data: Record<string, any> }>; result: 'ok' | 'ok-legacy' } | null = null;
  let indexedHit = false;

  // O(1) fast path via staff_pin_index (peppered doc first, legacy doc second
  // while the pepper rolls out); falls back to collection scan for legacy accounts.
  // A legacy hit still backfills the peppered doc below and deletes the legacy one.
  const indexRef = db.collection(PIN_INDEX_COLLECTION).doc(pinFp);
  const tryIndexRef = async (ref: FirebaseFirestore.DocumentReference, isPrimary: boolean): Promise<void> => {
    const indexSnap = await ref.get();
    if (!indexSnap.exists) return;
    let hit = false;
    const staffDocId = typeof indexSnap.data()?.staffDocId === 'string' ? indexSnap.data()!.staffDocId : '';
    if (staffDocId) {
      const staffSnap = await db.collection('staff_accounts').doc(staffDocId).get();
      if (staffSnap.exists) {
        const d = staffSnap.data()!;
        if (typeof d.pinHash === 'string' && d.pinHash.length > 0) {
          const check = await verifyPasswordAsync(pin, d.pinHash);
          if (check !== 'bad') {
            match = {
              entry: { id: staffSnap.id, pinHash: d.pinHash, payload: { id: staffSnap.id, docRef: staffSnap.ref, data: d } },
              result: check,
            };
            hit = true;
            if (isPrimary) indexedHit = true;
          }
        }
      }
    }
    if (!hit) {
      // Prune transactionally: re-check the doc still points at the stale
      // mapping we just failed to verify, so a concurrent login's backfill
      // that recreated this index (for a different account) is not clobbered.
      try {
        await db.runTransaction(async (tx) => {
          const fresh = await tx.get(ref);
          if (!fresh.exists) return;
          const freshStaffDocId = typeof fresh.data()?.staffDocId === 'string' ? fresh.data()!.staffDocId : '';
          if (freshStaffDocId !== staffDocId) return;
          tx.delete(ref);
        });
      } catch (err) {
        logger.warn(`Failed to prune stale staff_pin_index doc ${ref.id.slice(0, 8)}`, err);
      }
    }
  };
  await tryIndexRef(indexRef, true);
  if (!match && legacyPinFp !== pinFp) {
    await tryIndexRef(db.collection(PIN_INDEX_COLLECTION).doc(legacyPinFp), false);
  }

  if (!match) {
    // Verify a set of fingerprint-matched docs and re-read the winner so a
    // PIN rotation on another instance cannot be accepted from a stale query.
    const matchFromDocs = async (
      docs: readonly FirebaseFirestore.QueryDocumentSnapshot[],
    ): Promise<typeof match> => {
      const found = await findMatchingPinAccount(
        pin,
        docs.map((doc) => ({
          id: doc.id,
          pinHash: doc.data().pinHash,
          payload: { id: doc.id, docRef: doc.ref, data: doc.data() },
        })),
      );
      if (!found) return null;
      const check = await pinAccountHashStale(found.entry.payload);
      if (check.stale || !check.data) return null;
      found.entry.payload.data = check.data;
      return found;
    };
    // O(1) fingerprint lookup: only accounts whose stored pinFingerprint
    // matches this PIN can hold it. This replaces the old full-collection
    // scan for every wrong PIN / unindexed login (up to 500 docs read twice
    // per attempt on a large staff roster).
    const fingerprintDocs = await fetchStaffAccountsByPinFingerprint(db, [pinFp, legacyPinFp]);
    if (fingerprintDocs && fingerprintDocs.length > 0) {
      match = await matchFromDocs(fingerprintDocs);
    }
    if (!match) {
      // Legacy accounts (no stored pinFingerprint) cannot be found by the
      // fingerprint query. Skip the scan entirely when every account is
      // fingerprinted; otherwise scan once and cache only the legacy docs.
      const allFingerprinted = await allStaffAccountsFingerprinted(db);
      if (!allFingerprinted) {
        const cachedScan = staffScanCacheByDb.get(db);
        const cacheFresh = Boolean(cachedScan && Date.now() - cachedScan.attemptedAt < STAFF_SCAN_CACHE_TTL_MS);
        let legacyDocs: FirebaseFirestore.QueryDocumentSnapshot[];
        if (cacheFresh && cachedScan) {
          legacyDocs = cachedScan.docs;
        } else {
          const allDocs = await fetchAllStaffAccountDocs(db, ['pinHash', 'username', 'role', 'pinFingerprint']);
          legacyDocs = fingerprintDocs === null
            // Minimal fake without where(): preserve the old fingerprint-narrowed scan.
            ? allDocs.filter((doc) => {
                const fp = typeof doc.data().pinFingerprint === 'string' ? doc.data().pinFingerprint : '';
                return fp.length === 0 || fp === pinFp || fp === legacyPinFp;
              })
            : allDocs.filter((doc) => {
                const fp = doc.data().pinFingerprint;
                return typeof fp !== 'string' || fp.length === 0;
              });
          staffScanCacheByDb.set(db, { attemptedAt: Date.now(), docs: legacyDocs });
        }
        if (legacyDocs.length > 0) {
          // A scan-cache hit can be up to STAFF_SCAN_CACHE_TTL_MS stale on
          // this instance: a PIN rotation on another instance invalidates
          // only its own cache, so the old PIN could still verify against
          // the cached hash. matchFromDocs re-reads the matched account.
          match = await matchFromDocs(legacyDocs);
        } else if (cacheFresh) {
          // L3: an empty candidate set from a *cached* scan can be stale (a
          // never-fingerprinted account provisioned out-of-band after the
          // cache filled has no fingerprint to narrow by, so all cached docs
          // miss). Refetch bypassing the cache once before concluding the PIN
          // belongs to nobody; only a fresh-scan empty set earns the dummy.
          const freshDocs = await fetchAllStaffAccountDocs(db, ['pinHash', 'username', 'role', 'pinFingerprint']);
          const freshLegacy = fingerprintDocs === null
            ? freshDocs.filter((doc) => {
                const fp = typeof doc.data().pinFingerprint === 'string' ? doc.data().pinFingerprint : '';
                return fp.length === 0 || fp === pinFp || fp === legacyPinFp;
              })
            : freshDocs.filter((doc) => {
                const fp = doc.data().pinFingerprint;
                return typeof fp !== 'string' || fp.length === 0;
              });
          staffScanCacheByDb.set(db, { attemptedAt: Date.now(), docs: freshLegacy });
          if (freshLegacy.length > 0) match = await matchFromDocs(freshLegacy);
        }
      }
      if (!match && fingerprintDocs !== null) {
        // A concurrent backfill/rotation can stamp a matching fingerprint
        // after the first query (and after the legacy scan). Re-query once
        // before concluding the PIN belongs to nobody.
        const retryDocs = await fetchStaffAccountsByPinFingerprint(db, [pinFp, legacyPinFp]);
        if (retryDocs && retryDocs.length > 0) match = await matchFromDocs(retryDocs);
      }
      if (!match) {
        // No fingerprint matches this PIN and no legacy account holds it:
        // the PIN belongs to nobody. One dummy scrypt keeps timing uniform
        // with a real verification miss.
        await verifyPasswordAsync(pin, DUMMY_SCRYPT_HASH);
      }
    }
  }

  if (!match) {
    logger.info('Staff PIN login failed: bad PIN');
    // Per-IP lockout is skipped when no IP was derivable (see verifyPinLogin):
    // the global budgets already counted this failure before verification.
    if (pinRateKey) {
      try {
        await recordLoginFailure(pinRateKey);
      } catch (err) {
        // Best-effort bookkeeping: a Firestore blip here must not mask the
        // decided bad-PIN verdict with a 500 (or refund the correctly-counted
        // global failure slot via verifyPinLogin's throw path). The global
        // budget was already reserved before verification, so skipping the
        // per-IP record loses nothing — log it so the degradation is visible.
        logger.warn('Failed to record PIN login failure', err);
      }
    }
    // The global failure slot was already reserved before verification, so the
    // budget cannot be overrun by concurrent guesses.
    return { success: false, message: GENERIC_PIN_FAIL };
  }

  const matchedUser = match.entry.payload;
  const matchedPinResult = match.result;

  const accountName = String(matchedUser.data.username || matchedUser.id);
  // Legacy upgrade below is compare-and-swap: re-read inside the transaction
  // and only write when the stored hash is still the hash we just verified,
  // so a concurrent admin rotation can never be overwritten by the stale
  // credential (which would also desync pinHash from pinFingerprint). The
  // upgrade returns the hash it wrote (or null when CAS aborted on a
  // rotation): the sibling backfill below must then refuse to stamp the
  // fingerprint/index for a PIN the account no longer holds, or it would
  // overwrite the rotation's fingerprint, recreate the old PIN's index doc,
  // and delete the new PIN's index entry — locking the new PIN out of the
  // fingerprint-narrowed scan. (Review round 1, D2.)
  let upgradedPinHash: string | null = null;
  if (matchedPinResult === 'ok-legacy' && matchedUser.docRef) {
    const upgraded = await hashPasswordAsync(pin);
    let applied = false;
    await db.runTransaction(async (tx) => {
      // Reset per attempt: a contended commit retries this callback, and a
      // stale `applied = true` from a lost attempt would claim an upgrade
      // that never landed when the retry early-returns on a rotation.
      applied = false;
      const fresh = await tx.get(matchedUser.docRef);
      if (!fresh.exists) return;
      if (fresh.data()?.pinHash !== matchedUser.data.pinHash) return;
      tx.update(matchedUser.docRef, { pinHash: upgraded });
      applied = true;
    });
    if (applied) {
      upgradedPinHash = upgraded;
      invalidateStaffScanCache(db);
      logger.info(`Upgraded legacy staff PIN hash to scrypt for ${matchedUser.id}`);
    } else {
      logger.info(`Legacy PIN upgrade for ${matchedUser.id} skipped: pinHash rotated concurrently`);
    }
  }

  const backfillPinIndex = async () => {
    if (indexedHit || !matchedUser.docRef) return;
    // On ok-legacy, only a backfill whose CAS actually applied may stamp
    // the fingerprint/index. expectedPinHash is the hash this login proved:
    // the pre-upgrade hash when no upgrade ran, the upgraded scrypt hash
    // after a successful CAS. A concurrent rotation changes pinHash away
    // from both, so the guard below aborts instead of desyncing.
    const expectedPinHash =
      matchedPinResult === 'ok-legacy' && upgradedPinHash ? upgradedPinHash : matchedUser.data.pinHash;
    try {
      await db.runTransaction(async (tx) => {
        const freshStaff = await tx.get(matchedUser.docRef);
        if (!freshStaff.exists) return;
        const freshData = freshStaff.data()!;
        if (freshData.pinHash !== expectedPinHash) return;
        const prevPinFp = typeof freshData.pinFingerprint === 'string' ? freshData.pinFingerprint : '';
        tx.set(matchedUser.docRef, { pinFingerprint: pinFp }, { merge: true });
        tx.set(indexRef, {
          staffDocId: matchedUser.id,
          updatedAt: FieldValue.serverTimestamp(),
        });
        if (prevPinFp && prevPinFp !== pinFp) {
          tx.delete(db.collection(PIN_INDEX_COLLECTION).doc(prevPinFp));
        }
      });
      invalidateStaffScanCache(db);
    } catch (err) {
      logger.warn(`Failed to backfill staff_pin_index for ${matchedUser.id}`, err);
    }
  };

  const [, , , , { role, customToken }] = await Promise.all([
    pinRateKey ? clearLoginAttempts(pinRateKey) : Promise.resolve(),
    // Best-effort: credentials are already verified, so a transient counter
    // failure must not reject the login (the slot simply stays reserved).
    refundReservedSlot(),
    matchedUser.docRef
      ? matchedUser.docRef.update({ lastLoginAt: FieldValue.serverTimestamp() }).catch((err) => {
          // Best-effort audit write: keep it non-fatal, but log it so a
          // Firestore degradation window is visible instead of silent (R1).
          logger.warn(`Failed to record lastLoginAt for staff PIN login ${matchedUser.id}`, err);
        })
      : Promise.resolve(),
    backfillPinIndex(),
    createStaffToken(matchedUser.id, matchedUser.data.role),
  ]);
  logger.info(`Staff PIN login successful for ${matchedUser.id} as ${role}`);
  if (isLegacyLengthPin(pin)) {
    // Interim sunset visibility (audit 2026-12-13): legacy 4-5-digit PINs
    // still log in (owner-timed cutoff pending, DEPLOYMENT_STATE.md §8),
    // but every success is counted loudly so remaining legacy accounts are
    // enumerable ahead of rejecting <6 digits at login. No account data
    // beyond the matched user id already in the success line above.
    logger.warn(`Staff PIN login used a legacy <6-digit PIN for ${matchedUser.id}; migrate to a 6-8 digit PIN before the cutoff`);
  }
  return { success: true, username: accountName, role, customToken, isLegacyPin: isLegacyLengthPin(pin) };
}

async function verifyPasswordLogin(
  db: Firestore,
  request: CallableRequest,
  usernameRaw: string | null,
  password: string | null,
) {
  const clientIp = clientIpFromRequest(request.rawRequest);
  // No derivable IP (mis-proxied traffic): skip the per-IP limiter and the
  // per-user+IP lockout pair and rely on the per-account global failure
  // budget below. Pooling no-IP callers into one shared 'unknown' bucket
  // would let anyone exhaust the shop-wide budget and lock every staff
  // password sign-in out for the window (mirrors verifyPinLogin). When an
  // IP exists the per-IP limiter behaves exactly as before.
  const pwIpRateKey = clientIp ? `staff:pw_ip:${clientIp}` : null;
  if (pwIpRateKey) {
    await enforceFixedWindowRateLimit(
      pwIpRateKey,
      PASSWORD_IP_RATE_MAX,
      PASSWORD_IP_WINDOW_MS,
      'Too many login attempts from this network. Please try again later.',
    );
  }

  if (!usernameRaw || !isValidPasswordInput(password)) {
    throw new HttpsError('invalid-argument', GENERIC_FAIL);
  }

  const username = cleanStr(usernameRaw, 64, 'username');
  if (!isValidStaffUsername(username)) throw new HttpsError('invalid-argument', GENERIC_FAIL);

  // Per-user+IP lockout is skipped when no IP was derivable (see above):
  // the per-account global failure budget below already counted this attempt.
  const rateKey = clientIp ? `staff:${username}:${clientIp}` : null;
  const userFailKey = `staff:pw_user:${username}`;
  if (rateKey) await checkRateLimit(rateKey);
  // Reserve the account's failure slot before verification so concurrent
  // guesses cannot all pass the check; a successful login refunds its own slot
  // below and leaves earlier failures counted.
  const reservedWindowStart = await checkAndRecordWindowFailure(
    userFailKey,
    PASSWORD_USER_FAIL_MAX,
    PASSWORD_USER_FAIL_WINDOW_MS,
    'Too many failed login attempts for this account. Please try again later.',
  );
  const fail = async () => {
    if (rateKey) {
      try {
        await recordLoginFailure(rateKey);
      } catch (err) {
        // Best-effort bookkeeping: a Firestore blip here must not mask the
        // decided bad-password verdict with a 500. The per-account global
        // failure budget was already reserved before verification, so
        // skipping the per-IP record loses nothing — log it instead.
        logger.warn('Failed to record password login failure', err);
      }
    }
    return { success: false, message: GENERIC_FAIL };
  };

  // From here the failure slot is reserved. Any unexpected throw before a
  // verdict (transient Firestore error, token-mint failure) must refund it:
  // an infrastructure flake is not a bad password and must not lock the
  // account out for the window (mirrors verifyPinLogin). Both paths refund the
  // same live-window slot (releaseWindowSlotIfCurrent is an alias of
  // releaseWindowSlot), generation-checked so a success landing after
  // rollover cannot decrement the fresh window; the flag keeps the refund
  // single-shot.
  let slotRefunded = false;
  const refundSlot = async (): Promise<void> => {
    if (slotRefunded) return;
    slotRefunded = true;
    await releaseWindowSlot(userFailKey, PASSWORD_USER_FAIL_WINDOW_MS, reservedWindowStart).catch((err) => {
      // Best-effort refund: non-fatal, but logged so a stuck slot is visible (D5).
      logger.warn('Failed to refund reserved password login slot', err);
    });
  };
  try {
    const staffRef = db.collection('staff_accounts').doc(username);
    const doc = await staffRef.get();
    if (!doc.exists) {
      // Run scrypt even for unknown usernames to prevent timing-based username enumeration.
      await verifyPasswordAsync(password, DUMMY_SCRYPT_HASH);
      logger.info('Staff login failed: unknown user');
      return fail();
    }

    const data = doc.data()!;
    if (!data.passwordHash) {
      logger.error('Staff account missing passwordHash');
      // The account cannot authenticate, so refund only this attempt's slot
      // rather than erasing failures recorded for earlier guesses.
      await refundSlot();
      throw new HttpsError('internal', 'Server misconfigured');
    }

    const result = await verifyPasswordAsync(password, data.passwordHash);
    if (result === 'bad') {
      logger.info('Staff login failed: bad password');
      return fail();
    }

    if (result === 'ok-legacy') {
      // Compare-and-swap: only upgrade when the stored hash is still the
      // legacy hash we just verified, so a concurrent admin rotation is
      // never silently reverted to the old password.
      const upgraded = await hashPasswordAsync(password);
      await db.runTransaction(async (tx) => {
        const fresh = await tx.get(staffRef);
        if (!fresh.exists) return;
        if (fresh.data()?.passwordHash !== data.passwordHash) return;
        tx.update(staffRef, { passwordHash: upgraded });
      });
      logger.info('Upgraded legacy staff password hash to scrypt');
    }

    const [, , , { role, customToken }] = await Promise.all([
      rateKey ? clearLoginAttempts(rateKey) : Promise.resolve(),
      refundSlot(),
      staffRef.update({ lastLoginAt: FieldValue.serverTimestamp() }).catch((err) => {
        // Best-effort audit write: keep it non-fatal, but log it (R1).
        logger.warn(`Failed to record lastLoginAt for staff password login ${username}`, err);
      }),
      createStaffToken(username, data.role),
    ]);
    logger.info('Staff login successful');
    return { success: true, username: data.username || username, role, customToken };
  } catch (err) {
    await refundSlot();
    throw err;
  }
}

export const verifyStaff = onCall(
  // 120s: the fallback for never-indexed PINs scans up to 500 hashes at low
  // concurrency; the login client allows 150s (login.ts), so the server
  // scan completes client-side too rather than being killed mid-scan.
  // NOTE: STAFF_PIN_PEPPER is declared in secrets.ts but deliberately NOT
  // bound here yet — firebase-tools validates bound secrets at deploy time
  // and throws on a 404, and the secret is not provisioned in prod. Bind
  // `secrets: [staffPinPepper]` only after provisioning (DEPLOYMENT_STATE §1/§8).
  { memory: '512MiB', concurrency: 10, timeoutSeconds: 120 },
  async (request) => {
  const pin = typeof request.data?.pin === 'string' ? request.data.pin.trim() : null;
  const usernameRaw = typeof request.data?.username === 'string' ? request.data.username.trim().toLowerCase() : null;
  const password = typeof request.data?.password === 'string' ? request.data.password : null;

  const db = getFirestore();
  await ensureStaffSeeded(db);

  if (pin) return verifyPinLogin(db, request, pin);
  return verifyPasswordLogin(db, request, usernameRaw, password);
});

export const updateStaffPin = onCall(
  // No STAFF_PIN_PEPPER binding yet — see the note on verifyStaff above.
  { memory: '512MiB', concurrency: 10, timeoutSeconds: 120 },
  async (request) => {
  // Credential mutation: fail closed on an inconclusive revocation check
  // (F6) — a revoked session must not rotate the PIN during an Auth outage.
  const uid = await requireStaffAsync(request, { failClosedOnInconclusive: true });
  const updateRateKey = `staff:pin_update:${uid}`;
  await enforceFixedWindowRateLimit(
    `staff:pin_update_window:${uid}`,
    PIN_UPDATE_RATE_MAX,
    PIN_UPDATE_WINDOW_MS,
    'Too many PIN update attempts. Please try again later.',
  );
  await checkRateLimit(updateRateKey);

  const currentPassword = parseCurrentPassword(request.data?.currentPassword);
  const newPin = cleanStr(request.data?.newPin, 16, 'newPin');
  if (!NEW_PIN_RE.test(newPin)) {
    throw new HttpsError('invalid-argument', 'PIN must be between 6 and 8 digits');
  }

  const username = staffDocIdFromUid(uid);
  const db = getFirestore();
  const staffRef = db.collection('staff_accounts').doc(username);
  const doc = await staffRef.get();
  if (!doc.exists) {
    throw new HttpsError('not-found', 'Staff account not found');
  }

  const data = doc.data()!;
  if (!data.passwordHash) {
    throw new HttpsError('internal', 'Server misconfigured');
  }
  const pwCheck = await verifyPasswordAsync(currentPassword, data.passwordHash);
  if (pwCheck === 'bad') {
    // Best-effort bookkeeping (review round 1, D2): the verdict is already
    // decided, so a login_attempts write failure must not mask it with a
    // 500. The fixed-window budget was already reserved before this check.
    try {
      await recordLoginFailure(updateRateKey);
    } catch (err) {
      logger.warn('Failed to record updateStaffPin password failure', err);
    }
    // Distinct code (audit L4, 2026-12-13): the staff client detects
    // "wrong current password, still signed in" by code, not by message
    // prose — a server copy edit must not silently turn a typo into a
    // full logout.
    throw new HttpsError('failed-precondition', 'Invalid current password');
  }

  // Narrow the conflict check by fingerprint like the login scan: a
  // fingerprinted account whose stored fingerprint differs from the new
  // PIN's provably cannot hold it, so only fingerprint-matching (or
  // never-fingerprinted) accounts pay a scrypt verify. The fingerprint query
  // is indexed; the bounded scan only runs for legacy accounts or minimal
  // test fakes without where().
  const pepperForFp = staffPinPepperFromEnv();
  const newPinFpForScan = pinIndexDocId(newPin, pepperForFp);
  const legacyPinFpForScan = pepperForFp ? pinIndexDocId(newPin) : newPinFpForScan;
  const fingerprintDocs = await fetchStaffAccountsByPinFingerprint(db, [newPinFpForScan, legacyPinFpForScan]);
  let conflict: { entry: { id: string; pinHash?: unknown; payload: string }; result: 'ok' | 'ok-legacy' } | null = null;
  if (fingerprintDocs === null) {
    // Minimal fake without where(): preserve the old bounded scan.
    const allStaffDocs = await fetchAllStaffAccountDocs(db, ['pinHash', 'pinFingerprint']);
    const conflictCandidates = allStaffDocs
      .filter((other) => other.id !== username)
      .filter((other) => {
        const fp = typeof other.data().pinFingerprint === 'string' ? other.data().pinFingerprint : '';
        return fp.length === 0 || fp === newPinFpForScan || fp === legacyPinFpForScan;
      })
      .map((other) => ({ id: other.id, pinHash: other.data().pinHash, payload: other.id }));
    conflict = await findMatchingPinAccount(newPin, conflictCandidates);
  } else {
    const fingerprintCandidates = fingerprintDocs
      .filter((other) => other.id !== username)
      .map((other) => ({ id: other.id, pinHash: other.data().pinHash, payload: other.id }));
    conflict = await findMatchingPinAccount(newPin, fingerprintCandidates);
    if (!conflict && !(await allStaffAccountsFingerprinted(db))) {
      // Legacy accounts (no stored pinFingerprint) cannot be found by the
      // fingerprint query. Scan fresh (no scan cache) so a just-provisioned
      // legacy account cannot slip past the uniqueness check.
      const allStaffDocs = await fetchAllStaffAccountDocs(db, ['pinHash', 'pinFingerprint']);
      const legacyCandidates = allStaffDocs
        .filter((other) => other.id !== username)
        .filter((other) => {
          const fp = other.data().pinFingerprint;
          return typeof fp !== 'string' || fp.length === 0;
        })
        .map((other) => ({ id: other.id, pinHash: other.data().pinHash, payload: other.id }));
      conflict = await findMatchingPinAccount(newPin, legacyCandidates);
    }
  }
  if (conflict) {
    try {
      await recordLoginFailure(updateRateKey);
    } catch (err) {
      logger.warn('Failed to record updateStaffPin conflict failure', err);
    }
    throw new HttpsError('invalid-argument', 'Unable to set this PIN. Please choose a different PIN.');
  }

  const newPinHash = await hashPasswordAsync(newPin);
  const upgradedPasswordHash = pwCheck === 'ok-legacy' ? await hashPasswordAsync(currentPassword) : null;
  const newPinFp = pinIndexDocId(newPin, staffPinPepperFromEnv());
  const newIndexRef = db.collection(PIN_INDEX_COLLECTION).doc(newPinFp);

  // The pre-transaction scan above already verified no other account holds
  // this PIN, so the transaction only re-checks index ownership and the
  // owner's stored pinFingerprint (no scrypt inside the transaction: it holds
  // the read-set while CPU-heavy hashing runs, and contention retries re-run
  // it). A matching fingerprint means the owner still holds this PIN: refuse.
  // A mismatched or missing fingerprint is a stale index entry to repair.
  try {
    await db.runTransaction(async (tx) => {
      const [freshStaffSnap, existingIndexSnap] = await Promise.all([
        tx.get(staffRef),
        tx.get(newIndexRef),
      ]);
      if (!freshStaffSnap.exists) {
        throw new HttpsError('not-found', 'Staff account not found');
      }
      if (existingIndexSnap.exists && existingIndexSnap.data()?.staffDocId !== username) {
        const ownerId = existingIndexSnap.data()?.staffDocId;
        if (typeof ownerId === 'string' && ownerId) {
          const ownerSnap = await tx.get(db.collection('staff_accounts').doc(ownerId));
          const ownerData = ownerSnap.exists ? ownerSnap.data()! : undefined;
          const ownerFp = ownerData && typeof ownerData.pinFingerprint === 'string' ? ownerData.pinFingerprint : '';
          if (ownerFp === newPinFp) {
            throw new HttpsError('invalid-argument', 'Unable to set this PIN. Please choose a different PIN.');
          }
          // The owner has no stored fingerprint, so the index entry cannot be
          // proven stale: someone may still log in with this PIN via the
          // legacy scan. Refuse rather than let two accounts share one PIN
          // and the index-steal silently pick a winner. (The pre-transaction
          // pinHash scan already ran, so this only fires for fingerprint-less
          // legacy accounts; their owner can clear it by logging in once with
          // PIN, which backfills the fingerprint, or by changing PIN.)
          if (!ownerFp && ownerData?.pinHash) {
            throw new HttpsError('invalid-argument', 'Unable to set this PIN. Please choose a different PIN.');
          }
        }
      }
      const prevPinFp = typeof freshStaffSnap.data()?.pinFingerprint === 'string'
        ? freshStaffSnap.data()!.pinFingerprint
        : '';
      const updatePayload: Record<string, any> = {
        pinHash: newPinHash,
        pinFingerprint: newPinFp,
        updatedAt: FieldValue.serverTimestamp(),
      };
      // Legacy password upgrade is compare-and-swap too (review round 1,
      // D2): only write the upgraded hash when the stored passwordHash is
      // still the hash we just verified, so a concurrent rotation resets
      // is never silently reverted by this login's stale credential.
      if (upgradedPasswordHash && freshStaffSnap.data()?.passwordHash === data.passwordHash) {
        updatePayload.passwordHash = upgradedPasswordHash;
      }
      tx.set(staffRef, updatePayload, { merge: true });
      tx.set(newIndexRef, {
        staffDocId: username,
        updatedAt: FieldValue.serverTimestamp(),
      });
      if (prevPinFp && prevPinFp !== newPinFp) {
        tx.delete(db.collection(PIN_INDEX_COLLECTION).doc(prevPinFp));
      }
    });
  } catch (err) {
    if (err instanceof HttpsError && err.code === 'invalid-argument') {
      try {
        await recordLoginFailure(updateRateKey);
      } catch (recordErr) {
        logger.warn('Failed to record updateStaffPin transaction failure', recordErr);
      }
    }
    throw err;
  }

  await clearLoginAttempts(updateRateKey);
  invalidateStaffScanCache(db);
  logger.info(`Updated PIN for staff account ${username}`);
  return { success: true };
});
