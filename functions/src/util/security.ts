import { HttpsError, CallableRequest } from 'firebase-functions/v2/https';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import * as logger from 'firebase-functions/logger';
import * as crypto from 'crypto';
import { promisify } from 'util';

const scryptAsync = promisify(crypto.scrypt);

/** Max allowed failed logins before lockout, and lockout duration. */
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const LOGIN_ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_RATE_LIMIT_TTL_MS = 60 * 60 * 1000;
const MISSING_CLIENT_IP_WARN_MS = 10 * 60 * 1000;
let missingClientIpWarnedAt = 0;

/** Clears the missing-IP warning throttle (tests only). */
export function resetMissingClientIpWarning(): void {
  missingClientIpWarnedAt = 0;
}

/**
 * Every request that arrives without a derivable client IP shares one rate-limit
 * bucket, so a misconfigured proxy silently throttles the whole shop. Warn once
 * per window instead of failing silently.
 */
function warnMissingClientIp(): void {
  const now = Date.now();
  if (now - missingClientIpWarnedAt < MISSING_CLIENT_IP_WARN_MS) return;
  missingClientIpWarnedAt = now;
  logger.warn(
    'clientIpFromRequest found no client IP (x-forwarded-for, ip and socket all empty); all such callers share one rate-limit bucket. Check the proxy header configuration.',
  );
}

/**
 * Requires a signed-in staff/admin user (Firebase Auth custom claims set by
 * verifyStaff). Throws unauthenticated/permission-denied.
 * Covers checklist #6 (server-side auth) + #7 (lock record access).
 */
export function requireStaff(request: CallableRequest): string {
  const uid = request.auth?.uid;
  const role = (request.auth?.token as any)?.role;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in required');
  if (role !== 'staff' && role !== 'admin') {
    throw new HttpsError('permission-denied', 'Staff access required');
  }
  return uid;
}

/** True when an Admin SDK auth error means this session must stop working now. */
export function isTokenRevokedError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  // `auth/user-disabled` (D2): `verifyIdToken(token, true)` throws it when
  // the account is disabled — same dead-session semantics as revocation,
  // so it rejects through this branch rather than warn-and-proceed.
  return (
    code === 'auth/id-token-revoked' ||
    code === 'auth/user-not-found' ||
    code === 'auth/user-disabled'
  );
}

/**
 * True when an Admin SDK auth error proves the presented token itself is
 * dead (expired or malformed), as opposed to a transient Auth outage.
 * `auth/id-token-expired` can only fire with a token whose `exp` has passed
 * — the framework verified signature claims on the way in, but a stale
 * tablet clock or replayed token would otherwise ride the fail-open
 * fallback below until the next genuine revocation check. `auth/argument-error`
 * is the Admin SDK's "bad token format" rejection. Both fail closed in
 * {@link verifySessionNotRevoked}; genuine blips (`auth/internal-error`,
 * network) still warn-and-proceed so the shop is never locked out by an
 * Auth outage (BUG-3). Note `auth/id-token-expired` is also returned when
 * the token is well-formed but past `exp` even if the framework's own
 * claims check slipped it through on clock skew.
 */
export function isTokenExpiredOrInvalidError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code !== 'auth/id-token-expired' && code !== 'auth/argument-error') return false;
  // `verifyIdToken` against the Auth emulator (local E2E) rejects the
  // emulator's unsigned tokens with `auth/argument-error` — the emulator
  // decodes claims without verifying, so the revocation re-check cannot
  // validate here at all. That is an environment limit, not a dead token;
  // production never runs under an emulator. Same reasoning for the
  // expired case: an emulator token past `exp` is still a test seam token.
  if (isEmulatorEnvironment()) return false;
  return true;
}

/**
 * True under a local emulator (Auth/Firestore/Functions) or a `demo-*`
 * project — environments where `verifyIdToken` with revocation checking
 * cannot validate at all (unsigned emulator tokens are rejected with
 * `auth/argument-error` even when well-formed). Production never sets
 * these. Centralized so every revocation fallback below carves out the
 * emulator the same way {@link isTokenExpiredOrInvalidError} does.
 */
export function isEmulatorEnvironment(): boolean {
  const emulatorEnvKeys = [
    'FIREBASE_AUTH_EMULATOR_HOST',
    'FIREBASE_DATABASE_EMULATOR_HOST',
    'FIRESTORE_EMULATOR_HOST',
    'FUNCTIONS_EMULATOR',
  ];
  if (emulatorEnvKeys.some((k) => (process.env[k] ?? '').trim().length > 0)) return true;
  return (process.env.GCLOUD_PROJECT ?? '').startsWith('demo-');
}

/** Extracts the raw callable bearer token from `Authorization: Bearer …`, '' when absent. */
export function extractBearerToken(
  rawRequest?: { headers?: Record<string, unknown> },
): string {
  const header = rawRequest?.headers?.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match ? match[1].trim() : '';
}

/**
 * `requireStaff` plus live-session revocation (P1-3/A5): after the claim
 * check, re-verifies the raw ID token with the revocation check enabled,
 * so `revokeRefreshTokens` (functions/scripts/revoke-staff-session.js)
 * kills an already-minted token immediately instead of at ~1h expiry when
 * a staffer is demoted/deleted mid-shift on a shared tablet.
 *
 * Fallbacks, deliberately narrow:
 * - No bearer token on the request (unit-test `.run()` seams, where the
 *   framework's claim verification is simulated): claims already passed,
 *   proceed. Production callable traffic always carries the header.
 * - A non-revocation verify error (Auth blip): warn and proceed on the
 *   already-verified claims rather than locking the whole shop out of
 *   staff callables during an Auth outage. Revocation errors
 *   (`auth/id-token-revoked`, deleted user) always reject.
 *
 * The `firestore.rules` half (the `kds_orders` live listener) needs a
 * coordinated rules deploy — see docs/DEPLOYMENT_STATE.md §8 A5.
 */
let missingBearerTokenWarnedAt = 0;
const MISSING_BEARER_TOKEN_WARN_MS = 10 * 60 * 1000;

/**
 * R1 observability: timestamps of inconclusive revocation checks (Auth blip,
 * missing bearer). The warn-only posture is deliberate, but a sustained rate
 * (Outage / header-dropping proxy) must be visible, not silent privilege
 * retention. Bounded: pruned to the trailing window on every insert and
 * cleared when the threshold alert fires. Threshold semantics: ≥20
 * inconclusives within 5 minutes emit ONE error-level log line, then reset.
 */
const REVOKED_CHECK_INCONCLUSIVE_WINDOW_MS = 5 * 60 * 1000;
const REVOKED_CHECK_INCONCLUSIVE_THRESHOLD = 20;
const revokedCheckInconclusiveAt: number[] = [];

/** Clears the missing-bearer-token warning throttle (tests only). */
export function resetMissingBearerTokenWarning(): void {
  missingBearerTokenWarnedAt = 0;
  revokedCheckInconclusiveAt.length = 0;
}

/**
 * Records one inconclusive revocation check (Auth blip OR missing bearer)
 * and, at the sustained-rate threshold, emits ONE error-level line so a
 * prolonged outage / header-dropping proxy is ops-visible instead of silent
 * warn-only privilege retention (R1). Called from both inconclusive branches
 * of `verifySessionNotRevoked`; the missing-bearer branch keeps its own
 * throttled warn alongside. Per-instance by design (observability only).
 */
function recordInconclusiveCheck(kind: 'missing-bearer' | 'auth-blip'): void {
  const now = Date.now();
  revokedCheckInconclusiveAt.push(now);
  // Structured per-check line: the per-instance threshold below can stay
  // silent fleet-wide under instance fan-out (10 instances splitting the
  // rate), so every inconclusive also emits a log-based metric line a
  // fleet-wide alert can count. Message prefix is the aggregation key.
  logger.warn(`REVOCATION_CHECK_INCONCLUSIVE kind=${kind}`);
  while (revokedCheckInconclusiveAt.length && revokedCheckInconclusiveAt[0] < now - REVOKED_CHECK_INCONCLUSIVE_WINDOW_MS) {
    revokedCheckInconclusiveAt.shift();
  }
  if (revokedCheckInconclusiveAt.length >= REVOKED_CHECK_INCONCLUSIVE_THRESHOLD) {
    logger.error(
      `verifySessionNotRevoked: ${revokedCheckInconclusiveAt.length} inconclusive revocation checks in the last ${REVOKED_CHECK_INCONCLUSIVE_WINDOW_MS}ms; staff privileges are being granted on verified claims only (warn-only posture). Investigate Auth availability.`,
    );
    revokedCheckInconclusiveAt.length = 0;
  }
}

export interface RequireStaffOptions {
  /**
   * Mutations fail closed on an inconclusive revocation check (Auth blip or
   * missing bearer) instead of proceeding on verified claims: a revoked
   * staffer keeps read access during an outage but cannot change prices,
   * fees, or PINs until Auth recovers. Reads keep the default fail-open
   * posture so an Auth outage never locks the shop out of its own board.
   */
  failClosedOnInconclusive?: boolean;
}

export async function requireStaffAsync(request: CallableRequest, opts?: RequireStaffOptions): Promise<string> {
  const uid = requireStaff(request);
  await verifySessionNotRevoked(request, opts);
  return uid;
}

/**
 * Revocation half of `requireStaffAsync`, split out for the mixed-audience
 * callables (placeOrder, createCheckoutSession, verifyCheckoutPayment) whose
 * staff privileges ride on the same claim check but which also serve
 * anonymous customers. Callers gate on the claim first, then — only when a
 * staff/admin claim is present — await this so a revoked session fails
 * closed instead of enjoying POS privileges until token expiry (~1h).
 * Customers without a staff claim never reach it (no Auth call, no new
 * failure mode). Same narrow fallbacks as `requireStaffAsync`: no bearer
 * token (test `.run()` seams) proceeds on verified claims with a throttled
 * warning; a non-revocation verify error (Auth blip) warns and proceeds;
 * revocation/deleted-user errors always reject. Provably-dead-token errors
 * (`auth/id-token-expired`, malformed) also reject (BUG-3): coasting on
 * verified claims is only safe while the token might still be live.
 */
export async function verifySessionNotRevoked(request: CallableRequest, opts?: RequireStaffOptions): Promise<void> {
  const failClosed = opts?.failClosedOnInconclusive === true;
  const rawToken = extractBearerToken(request.rawRequest);
  if (!rawToken) {
    // Test seams (`.run()` with simulated claims) land here. Production
    // callable traffic always carries the header, so a silent pass would
    // hide a framework/proxy change that drops it (skipping the revocation
    // check below). Warn throttled instead of failing closed, which would
    // lock the shop out of every staff callable.
    const now = Date.now();
    if (now - missingBearerTokenWarnedAt >= MISSING_BEARER_TOKEN_WARN_MS) {
      missingBearerTokenWarnedAt = now;
      logger.warn(
        'requireStaffAsync: no bearer token on request; proceeding on verified claims without the revocation check. ' +
        'Expected only from unit-test .run() seams — if this fires in production, the callable framework is not forwarding the Authorization header.',
      );
    }
    recordInconclusiveCheck('missing-bearer');
    // Fail-closed mutations reject WITHOUT a bearer too (F6): production
    // always carries one, so a header-less mutation request is either a
    // test seam (which must stub a live token) or a stripped-header proxy
    // — both must not reach a write. Reads keep the warn-and-proceed seam.
    // Emulator carve-out (audit M1 follow-up): under a local emulator the
    // revocation re-check cannot validate unsigned tokens at all, so the
    // claim the framework decoded IS the authentication there — the same
    // carve-out isTokenExpiredOrInvalidError applies. Production sets no
    // emulator env, so this branch is unreachable live.
    if (failClosed && !isEmulatorEnvironment()) {
      throw new HttpsError('unavailable', 'Session check unavailable. Try again shortly.');
    }
    return;
  }
  try {
    await getAuth().verifyIdToken(rawToken, true);
  } catch (err) {
    if (isTokenRevokedError(err)) {
      throw new HttpsError('permission-denied', 'Session revoked. Sign in again.');
    }
    if (isTokenExpiredOrInvalidError(err)) {
      // The token is provably dead (past `exp` or malformed) — there is
      // nothing live to proceed on, so fail closed (BUG-3). A transient
      // Auth blip still falls through to warn-and-proceed below.
      throw new HttpsError('unauthenticated', 'Session expired. Sign in again.');
    }
    // R1: fail-open on Auth blips is deliberate (never lock the shop out), but
    // count sustained inconclusives so an Auth outage is visible as a rate,
    // not silent privilege retention (missing-bearer counts the same way).
    recordInconclusiveCheck('auth-blip');
    // Emulator carve-out (audit M1 follow-up): verifyIdToken can never
    // validate an unsigned emulator token, so under an emulator the
    // framework-decoded claim is the authentication — proceed (with the
    // inconclusive counter above still recording it). Production has no
    // emulator env, so fail-closed mutations still reject live.
    if (failClosed && !isEmulatorEnvironment()) {
      throw new HttpsError('unavailable', 'Session check unavailable. Try again shortly.');
    }
    logger.warn('Staff token revocation check inconclusive; proceeding on verified claims', err);
  }
}

/**
 * Strip lone surrogates: a name/phone pasted from a malformed client (or cut
 * at a cap boundary through an astral character) can carry an unpaired
 * surrogate, which Firestore rejects as invalid UTF-8 at write time. Mirrors
 * the client-side `sliceCodeUnits` guard (app/src/kiosk/order.ts).
 */
export function stripLoneSurrogates(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i++;
      }
      // Lone high surrogate: drop it.
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Lone low surrogate: drop it.
    } else {
      out += s[i];
    }
  }
  return out;
}

/** Trim + cap a free-text field. Throws invalid-argument when required & empty. */
export function cleanStr(v: unknown, max = 200, field = 'field'): string {
  const s = stripLoneSurrogates(typeof v === 'string' ? v.trim() : '');
  if (s.length === 0) throw new HttpsError('invalid-argument', `Missing ${field}`);
  if (s.length > max) throw new HttpsError('invalid-argument', `${field} too long`);
  return s;
}

/** Optional free-text field: '' when absent, capped when present. */
export function optStr(v: unknown, max = 500): string {
  if (v == null) return '';
  if (typeof v !== 'string') throw new HttpsError('invalid-argument', 'Invalid field');
  const s = stripLoneSurrogates(v.trim());
  if (s.length > max) throw new HttpsError('invalid-argument', 'Field too long');
  return s;
}

/** Positive integer within a sane range (money, quantities). */
export function cleanInt(v: unknown, max: number, field = 'field'): number {
  let n: number;
  if (typeof v === 'number') {
    n = v;
  } else if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    n = Number(v.trim());
  } else {
    throw new HttpsError('invalid-argument', `Invalid ${field}`);
  }
  if (!Number.isInteger(n) || n < 0 || n > max) {
    throw new HttpsError('invalid-argument', `Invalid ${field}`);
  }
  return n;
}

/** Alphanumeric Firestore auto-id format used for order documents. */
export const ALNUM_DOC_ID = /^[A-Za-z0-9]{1,64}$/;

/** Rejects path-traversal / weird doc IDs (#13: parameterized-query equivalent). */
export function validDocId(v: unknown, field = 'id'): string {
  const s = cleanStr(v, 128, field);
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new HttpsError('invalid-argument', `Invalid ${field}`);
  return s;
}

function hashToken(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
}

/**
 * Firestore-backed login rate limiter (#11). Keyed by hashed identifier so
 * the attempts collection holds no PII. Throws resource-exhausted on lockout.
 * Call recordLoginFailure() on bad password, clearLoginAttempts() on success.
 */
export async function checkRateLimit(key: string): Promise<void> {
  const db = getFirestore();
  const ref = db.collection('login_attempts').doc(hashToken(key));
  const snap = await ref.get();
  if (!snap.exists) return;
  const d = snap.data()!;
  const fails = d.fails || 0;
  if (fails < MAX_ATTEMPTS) return;
  const lockedUntil = d.lockedUntil?.toDate?.() as Date | undefined;
  if (lockedUntil && lockedUntil.getTime() > Date.now()) {
    const mins = Math.ceil((lockedUntil.getTime() - Date.now()) / 60000);
    throw new HttpsError('resource-exhausted', `Too many attempts. Try again in ${mins}m`);
  }
  // Stale lockout expired — clear atomically only when needed.
  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    if (!fresh.exists) return;
    const fd = fresh.data()!;
    const fFails = fd.fails || 0;
    const fLockedUntil = fd.lockedUntil?.toDate?.() as Date | undefined;
    const now = Date.now();
    if (fFails >= MAX_ATTEMPTS && fLockedUntil && fLockedUntil.getTime() > now) {
      const mins = Math.ceil((fLockedUntil.getTime() - now) / 60000);
      throw new HttpsError('resource-exhausted', `Too many attempts. Try again in ${mins}m`);
    }
    if (fFails >= MAX_ATTEMPTS && (!fLockedUntil || fLockedUntil.getTime() <= now)) {
      tx.delete(ref);
    }
  });
}

/** Computes the next login-failure counter, resetting expired lockouts instead of re-locking on a single miss. */
export function nextLoginFailureState(
  existing: Record<string, any> | undefined,
  nowMs = Date.now(),
): { fails: number; reset: boolean; lockedUntil?: Date } {
  const prevFails = typeof existing?.fails === 'number' && Number.isFinite(existing.fails) && existing.fails > 0
    ? existing.fails
    : 0;
  const rawLocked = existing?.lockedUntil;
  const lockedUntil = typeof rawLocked?.toDate === 'function'
    ? (rawLocked.toDate() as Date)
    : rawLocked instanceof Date
      ? rawLocked
      : undefined;
  const lockoutExpired = prevFails >= MAX_ATTEMPTS && (!lockedUntil || lockedUntil.getTime() <= nowMs);
  const fails = lockoutExpired ? 1 : prevFails + 1;
  return {
    fails,
    reset: lockoutExpired,
    ...(fails >= MAX_ATTEMPTS ? { lockedUntil: new Date(nowMs + LOCKOUT_MS) } : {}),
  };
}

export async function recordLoginFailure(key: string): Promise<void> {
  const db = getFirestore();
  const ref = db.collection('login_attempts').doc(hashToken(key));
  const now = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const next = nextLoginFailureState(snap.exists ? snap.data() : undefined, now);
    const payload = {
      fails: next.fails,
      updatedAt: FieldValue.serverTimestamp(),
      expireAt: Timestamp.fromMillis(now + LOGIN_ATTEMPT_TTL_MS),
      ...(next.lockedUntil ? { lockedUntil: next.lockedUntil } : {}),
    };
    if (next.reset) {
      tx.set(ref, payload);
    } else {
      tx.set(ref, payload, { merge: true });
    }
  });
}

export async function clearLoginAttempts(key: string): Promise<void> {
  // Best-effort clear on successful login: a failed delete must not reject
  // the login, but log it so a Firestore degradation window is visible
  // instead of surfacing later as confusing lockout behavior (R1).
  await getFirestore().collection('login_attempts').doc(hashToken(key)).delete().catch((err) => {
    logger.warn('Failed to clear login attempts', err);
  });
}

export async function clearWindowBudget(key: string): Promise<void> {
  await getFirestore().collection('rate_limits').doc(hashToken(key)).delete().catch((err) => {
    logger.warn('Failed to clear rate-limit budget', err);
  });
}

/**
 * Returns one reserved failure slot after the guarded action succeeded. A
 * successful login must not erase failures recorded for other attempts, or an
 * attacker holding one valid PIN could reset the shared brute-force budget.
 * Only the live window is refundable: a slot charged in a window that has
 * since rolled over must not decrement the fresh window's counter (R-06).
 *
 * `reservedWindowStart` (the windowStart the reservation was charged into,
 * returned by the reserve helpers) makes the refund generation-checked: the
 * live-window age check alone cannot tell a success that landed just after a
 * rollover from one inside the fresh window — the stale doc's windowStart is
 * replaced, so the new window looks live and its counter gets decremented
 * (loosening the fresh budget by one slot per cross-boundary success).
 * Refund only when the stored windowStart still matches the reservation's.
 * The stamp is required: every production caller reserves through a helper
 * that returns it, so an unstamped refund would silently restore the legacy
 * age-only check this guard replaced.
 */
export async function releaseWindowSlot(key: string, windowMs: number, reservedWindowStart: number): Promise<void> {
  const db = getFirestore();
  const ref = db.collection('rate_limits').doc(hashToken(key));
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const d = snap.data()!;
    const windowStart = typeof d.windowStart === 'number' ? d.windowStart : 0;
    if (windowStart !== reservedWindowStart) return;
    if (Date.now() - windowStart >= windowMs) return;
    const count = typeof d.count === 'number' ? d.count : 0;
    if (count <= 1) {
      tx.delete(ref);
      return;
    }
    tx.set(ref, { count: count - 1 }, { merge: true });
  });
}

/**
 * Refunds a reserved failure slot only when the charged window is still the
 * live one. Used on global failure budgets (PIN login, account lockout, PIN
 * update): a success landing minutes later, after the fixed window rolled
 * over, must not erode the fresh window's budget or delete its counter doc.
 * There is deliberately no count ceiling here: each caller reserves exactly
 * one slot before verifying credentials, so refunding one slot on success
 * only ever undoes that attempt's own reservation. Capping the refund at a
 * fixed count made every success after 5 earlier failures net +1 (its slot
 * stayed charged), ratcheting the remaining budget away until the window
 * reset; the live-window check above is the guard R-06 actually needs.
 *
 * `reservedWindowStart` (see releaseWindowSlot) keeps the refund in the
 * window the slot was charged into, so a success landing just after rollover
 * cannot decrement the fresh window's counter.
 *
 * Implementation note (R3): this is exactly `releaseWindowSlot` with a
 * required `windowMs` — there is no separate "uncapped" variant, and the
 * window guard here is the same live-window check in both helpers. Kept as a
 * named alias so call sites read by intent (success-path refund = live-window
 * only). The callback lives in ONE place so the two can never drift.
 */
export async function releaseWindowSlotIfCurrent(key: string, windowMs: number, reservedWindowStart: number): Promise<void> {
  return releaseWindowSlot(key, windowMs, reservedWindowStart);
}

/** Extracts a best-effort client IP string from an Express/Cloud Functions request. */
export function clientIpFromRequest(
  rawRequest?: {
    ip?: unknown;
    headers?: Record<string, unknown>;
    socket?: { remoteAddress?: unknown };
  },
): string {
  const forwarded = rawRequest?.headers?.['x-forwarded-for'];
  const rawForwarded = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded;
  if (typeof rawForwarded === 'string' && rawForwarded.trim().length > 0) {
    // On Cloud Run / GFE, the real client IP is appended on the right; index 0 is client-spoofable.
    const parts = rawForwarded.split(',').map((s) => s.trim()).filter(Boolean);
    const rightmost = parts[parts.length - 1] || '';
    if (rightmost.length > 0) return rightmost.slice(0, 64);
  }
  if (typeof rawRequest?.ip === 'string' && rawRequest.ip.trim().length > 0) {
    return rawRequest.ip.trim().slice(0, 64);
  }
  if (typeof rawRequest?.socket?.remoteAddress === 'string' && rawRequest.socket.remoteAddress.trim().length > 0) {
    return rawRequest.socket.remoteAddress.trim().slice(0, 64);
  }
  warnMissingClientIp();
  return '';
}

async function updateFixedWindow(
  key: string,
  windowMs: number,
  limit?: { max: number; message: string; mergeReset?: boolean },
): Promise<number> {
  const db = getFirestore();
  const ref = db.collection('rate_limits').doc(hashToken(key));
  const now = Date.now();
  const ttlMs = Math.max(windowMs * 2, MIN_RATE_LIMIT_TTL_MS);
  let chargedWindowStart = now;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const d = snap.exists ? snap.data()! : null;
    const windowStart = typeof d?.windowStart === 'number' ? d.windowStart : 0;
    const count = typeof d?.count === 'number' ? d.count : 0;
    const inWindow = Boolean(d && now - windowStart < windowMs);
    if (inWindow && limit && count >= limit.max) {
      throw new HttpsError('resource-exhausted', limit.message);
    }
    if (inWindow) {
      chargedWindowStart = windowStart;
      tx.set(ref, {
        count: count + 1,
        updatedAt: FieldValue.serverTimestamp(),
        expireAt: Timestamp.fromMillis(windowStart + ttlMs),
      }, { merge: true });
      return;
    }
    chargedWindowStart = now;
    const resetDoc = {
      count: 1,
      windowStart: now,
      updatedAt: FieldValue.serverTimestamp(),
      expireAt: Timestamp.fromMillis(now + ttlMs),
    };
    if (limit?.mergeReset) tx.set(ref, resetDoc, { merge: true });
    else tx.set(ref, resetDoc);
  });
  return chargedWindowStart;
}

/**
 * Firestore-backed fixed-window rate limiter for public callables/webhooks and
 * global failure budgets. Throws resource-exhausted when maxRequests is exceeded.
 * Returns the windowStart the charge landed in, for releaseWindowSlot's
 * generation-checked refund.
 */
export async function enforceFixedWindowRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
  message = 'Too many requests. Please try again shortly.',
): Promise<number> {
  return updateFixedWindow(key, windowMs, { max: maxRequests, message });
}

/**
 * Read-only counterpart of {@link enforceFixedWindowRateLimit}: throws
 * `resource-exhausted` when the bucket's live window is already saturated,
 * but charges NOTHING (zero writes). Only meaningful against a bucket
 * some OTHER path charges (an unchecked bucket can never saturate — the
 * audit M3 valid-poll check against the never-charged per-order bucket
 * was exactly that dead guard, removed in review D2). Unused today;
 * retained as a tested utility for a future charge-elsewhere/check-here
 * limiter.
 */
export async function checkFixedWindowRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
  message = 'Too many requests. Please try again shortly.',
): Promise<void> {
  const db = getFirestore();
  const ref = db.collection('rate_limits').doc(hashToken(key));
  const snap = await ref.get();
  if (!snap.exists) return;
  const d = snap.data()!;
  const windowStart = typeof d.windowStart === 'number' ? d.windowStart : 0;
  const count = typeof d.count === 'number' ? d.count : 0;
  if (Date.now() - windowStart < windowMs && count >= maxRequests) {
    throw new HttpsError('resource-exhausted', message);
  }
}

/** Records one failure into a fixed-window budget; returns the charged windowStart. */
export async function recordWindowFailure(key: string, windowMs: number): Promise<number> {
  return updateFixedWindow(key, windowMs);
}

/**
 * Atomically checks the fixed-window failure budget and records one failure.
 * Separate check + increment reads let concurrent failures all pass the
 * threshold check before any of them writes, so use this on global budgets.
 * Returns the windowStart the reservation landed in, for a
 * generation-checked refund via releaseWindowSlot.
 */
export async function checkAndRecordWindowFailure(
  key: string,
  maxFailures: number,
  windowMs: number,
  message = 'Too many attempts. Please try again later.',
): Promise<number> {
  return updateFixedWindow(key, windowMs, { max: maxFailures, message, mergeReset: true });
}

// ─── Password hashing: scrypt with per-user salt (#10) ───

export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 32)) as Buffer;
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

function parseScryptHash(stored: string): { salt: string; hashBuf: Buffer } | null {
  const [, salt, hash] = stored.split('$');
  if (!salt || !hash || hash.length !== 64 || !/^[0-9a-f]{64}$/i.test(hash)) return null;
  return { salt, hashBuf: Buffer.from(hash, 'hex') };
}

function compareScrypt(calcBuf: Buffer, hashBuf: Buffer): 'ok' | 'bad' {
  return calcBuf.length === hashBuf.length && crypto.timingSafeEqual(calcBuf, hashBuf) ? 'ok' : 'bad';
}

function verifyLegacySha256(password: string, stored: string): 'ok-legacy' | 'bad' {
  const legacyBuf = Buffer.from(crypto.createHash('sha256').update(password).digest('hex'), 'utf8');
  const storedBuf = Buffer.from(stored, 'utf8');
  return legacyBuf.length === storedBuf.length && crypto.timingSafeEqual(legacyBuf, storedBuf) ? 'ok-legacy' : 'bad';
}

/** Verifies scrypt hashes; also accepts legacy unsalted sha256 for migration. */
export async function verifyPasswordAsync(password: string, stored: string): Promise<'ok' | 'ok-legacy' | 'bad'> {
  if (!stored.startsWith('scrypt$')) return verifyLegacySha256(password, stored);
  const parsed = parseScryptHash(stored);
  if (!parsed) return 'bad';
  return compareScrypt((await scryptAsync(password, parsed.salt, 32)) as Buffer, parsed.hashBuf);
}
