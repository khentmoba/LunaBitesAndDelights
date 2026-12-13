import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import * as crypto from 'crypto';
import { clientIpFromRequest, enforceFixedWindowRateLimit } from '../util/security';

const DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const STATUS_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const STATUS_RATE_WINDOW_MS = 60 * 1000;
/** Pre-auth ceiling: charges one slot per shape-valid probe before any order read.
 * Sized so legitimate receipt polling behind one carrier-NAT IP (4 polls/min/tab;
 * ~150 concurrent tabs) can never hit it — the cap exists to bound forged-token
 * floods, not to throttle shared-IP households. */
export const STATUS_PROBE_RATE_MAX = 2400;
export const STATUS_PROBE_KEY_PREFIX = 'order_status_probe:';

/** Rate-limit bucket key for one pre-auth probe from `ip` (pure, testable). */
export function probeRateKey(ip: string): string {
  return `${STATUS_PROBE_KEY_PREFIX}${ip || 'unknown'}`;
}

/** Narrow probe bucket keyed by IP+docId: one NAT address AND one order, so
 * its only legitimate traffic is receipt polls for a single order. Used only
 * as the in-memory gate key (see PROBE_MEM_SCOPED_MAX) when an IP is
 * derivable — the Firestore probe limiter stays keyed per IP. (pure, testable) */
export function probeMemScopedKey(ip: string, docId: string): string {
  return `${STATUS_PROBE_KEY_PREFIX}${ip || 'unknown'}:doc:${docId || 'unknown'}`;
}

/**
 * Probe bucket for a request whose client IP could not be derived. Keyed by
 * the (shape-valid) docId instead of the shared 'unknown' fallback so one
 * misconfigured source cannot exhaust the bucket for every no-IP caller
 * (P3-4): each guessed docId gets its own ceiling, while a flood against a
 * single docId is still capped. Forged probes for random docIds each open a
 * fresh bucket, but every such probe still costs the attacker a Firestore
 * read and hits the function deadline — the same exposure as any callable
 * behind maxInstances 10; the shared bucket no longer creates a shop-wide
 * lockout as a side effect. (pure, testable)
 */
export function probeRateKeyFor(docId: string): string {
  return `${STATUS_PROBE_KEY_PREFIX}doc:${docId || 'unknown'}`;
}

/**
 * Per-instance pre-read probe gate (audit F2). Bounded by a 60s TTL and a
 * hard key cap (CODING_STANDARDS cache rule): forged-token floods are shed
 * after PROBE_MEM_MAX reads per key per instance instead of paying a
 * Firestore read + write per probe. Module-level so the counts persist
 * across warm invocations on the same instance.
 */
const PROBE_MEM_WINDOW_MS = 60 * 1000;
const PROBE_MEM_MAX = 512;
const PROBE_MEM_MAX_KEYS = 4096;
/** Ceiling for the narrow IP+docId bucket: its key spans only one carrier
 * NAT (one IP) AND one order, so its only legitimate traffic is the handful
 * of tabs polling one receipt (~4/min each). Sized to mirror the Firestore
 * probe limiter's 2400/min ceiling, where forged single-doc probes are
 * already capped, so the in-memory gate can never 429 legitimate receipt
 * polls behind one NAT (audit B-2). */
export const PROBE_MEM_SCOPED_MAX = STATUS_PROBE_RATE_MAX;
const probeMemCounts = new Map<string, { count: number; resetAt: number }>();

/** Charges one probe slot; returns true when the window is exhausted. Pure except for the module map.
 * `limit` defaults to PROBE_MEM_MAX; callers pass a higher scoped ceiling
 * for narrowly-keyed buckets (see PROBE_MEM_SCOPED_MAX). */
export function probeMemCharge(key: string, nowMs = Date.now(), limit: number = PROBE_MEM_MAX): boolean {
  if (probeMemCounts.size >= PROBE_MEM_MAX_KEYS) {
    for (const [k, v] of probeMemCounts) {
      if (v.resetAt <= nowMs) probeMemCounts.delete(k);
    }
    if (probeMemCounts.size >= PROBE_MEM_MAX_KEYS) return true;
  }
  const entry = probeMemCounts.get(key);
  if (!entry || entry.resetAt <= nowMs) {
    probeMemCounts.set(key, { count: 1, resetAt: nowMs + PROBE_MEM_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
}

/** Test hook: clears the per-instance probe gate. */
export function resetProbeMemCounts(): void {
  probeMemCounts.clear();
}

/**
 * @deprecated Rate-limit bucket key for one token-valid poll against
 * `docId` (pure, testable). Retained for the retired write-charged
 * accounting (audit M3): token-valid polls no longer charge OR read this
 * bucket — the earlier read-only check against it was a dead guard
 * (nothing increments it), removed in review D2. Token possession plus
 * function concurrency (maxInstances 10) is the real bound; token-invalid
 * probes still pay the per-IP/per-doc probe charge above.
 */
export function orderStatusRateKey(docId: string): string {
  return `order_status:doc:${docId || 'unknown'}`;
}

const ALLOWED_STATUSES = new Set(['Pending', 'Preparing', 'Ready', 'Completed', 'Cancelled']);

export interface PublicOrderStatus {
  orderId: string;
  status: string;
  paymentStatus: string;
  type: string;
  updatedAtMs: number;
}

/** High-entropy, URL-safe token scoped to one order so customers can poll status without exposing PII. */
export function generateStatusToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

/** Constant-time check that the caller holds the exact per-order status token. */
export function verifyStatusToken(expected: unknown, provided: unknown): boolean {
  if (typeof expected !== 'string' || typeof provided !== 'string') return false;
  if (!STATUS_TOKEN_RE.test(expected) || !STATUS_TOKEN_RE.test(provided)) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function timestampToMs(value: unknown): number {
  if (!value) return 0;
  if (typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    const ms = (value as { toMillis: () => number }).toMillis();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    // PayMongo settlement writes `paidAt` as an ISO string, not a Timestamp.
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

/** Projects an order document to non-PII status fields safe for a receipt status tracker. */
export function serializeOrderStatus(data: Record<string, unknown>): PublicOrderStatus {
  const rawStatus = typeof data.status === 'string' ? data.status.trim() : 'Pending';
  const status = ALLOWED_STATUSES.has(rawStatus) ? rawStatus : 'Pending';
  const updatedAtMs = Math.max(
    timestampToMs(data.statusUpdatedAt),
    timestampToMs(data.updatedAt),
    timestampToMs(data.paidAt),
    timestampToMs(data.timestamp),
  );
  return {
    orderId: typeof data.orderId === 'string' ? data.orderId : '',
    status,
    paymentStatus: typeof data.paymentStatus === 'string' ? data.paymentStatus : '',
    type: typeof data.type === 'string' ? data.type : '',
    updatedAtMs,
  };
}

/**
 * Public callable for the kiosk receipt page to poll live kitchen progress
 * (`Pending` -> `Preparing` -> `Ready` -> `Completed` / `Cancelled`).
 * Requires both the Firestore document ID and the secret `statusToken` minted
 * when the order was placed, and returns zero customer PII.
 */
export const getOrderStatus = onCall(
  // 120s like every sibling callable: this does a read (plus a limiter
  // transaction on the token-invalid path), and on a cold instance the
  // 60s platform default can kill the first receipt polls mid-flight.
  // The client deadline is 60s (receipt-status.ts), so the server outlives it.
  { timeoutSeconds: 120 },
  async (request) => {
    const d = (request.data ?? {}) as Record<string, unknown>;
    const docId = typeof d.docId === 'string' ? d.docId.trim() : '';
    const statusToken = typeof d.statusToken === 'string' ? d.statusToken.trim() : '';

    if (!DOC_ID_RE.test(docId) || !STATUS_TOKEN_RE.test(statusToken)) {
      throw new HttpsError('invalid-argument', 'Valid order reference and status token are required');
    }

    // Cost shape (audit M3, 2026-12-13): legitimate receipt polls (every
    // 15s per tab) previously paid a per-IP probe transaction plus the
    // per-order transaction plus the read — two writes per poll on shared
    // carrier-NAT buckets. Now: token-valid polls pay ZERO limiter calls
    // (possession of the 192-bit secret is itself the authentication, so
    // a per-poll write charge bought nothing — see the note at the return),
    // and token-invalid probes pay the one per-IP probe transaction that
    // bounds forged-token floods at 2400/min/IP. The read is no longer
    // bounded by the probe bucket up front for EITHER path — function
    // concurrency (maxInstances 10) is the bound until the probe charge
    // fires, same as every other callable.
    const probeIp = clientIpFromRequest(request.rawRequest);
    // P3-4: with no derivable IP the probe bucket keys on docId rather than
    // one shared 'unknown' bucket, so a forged flood from any no-IP source
    // cannot 429 legitimate receipt polls behind the same misconfiguration.
    const chargeProbe = async (): Promise<void> => {
      const key = probeIp ? probeRateKey(probeIp) : probeRateKeyFor(docId);
      await enforceFixedWindowRateLimit(key, STATUS_PROBE_RATE_MAX, STATUS_RATE_WINDOW_MS);
    };

    // Pre-read in-memory gate (audit F2): charge the module-level
    // per-instance token bucket BEFORE the order read so a same-key
    // forged-token flood is shed without paying a Firestore read per
    // probe. Legitimate receipt polls (4/min/tab) pass through untouched
    // until the window trips; past that point new probes fail fast here
    // and token-invalid probes never reach the write-charged Firestore
    // probe limiter. Token-valid polls still pay zero Firestore writes
    // once they pass. Keying (audit B-2): a receipt page always knows its
    // docId (validated above), so with a derivable IP the gate key narrows
    // to IP+docId (one NAT, one order) with the 2400 ceiling the Firestore
    // per-IP limiter already enforces post-read, so >512 polls/min behind
    // one carrier NAT can no longer 429 legitimate receipt tabs. The old
    // broad per-IP 512 path is retired for every IP-present probe. A forged
    // single-doc flood is still shed pre-read at that same 2400 bound, and
    // cross-doc floods still pay their read (bounded by instance
    // concurrency), so this sheds same-key floods, not all floods.
    const memKey = probeIp ? probeMemScopedKey(probeIp, docId) : probeRateKeyFor(docId);
    const memLimit = probeIp ? PROBE_MEM_SCOPED_MAX : PROBE_MEM_MAX;
    if (probeMemCharge(memKey, Date.now(), memLimit)) {
      throw new HttpsError('resource-exhausted', 'Too many status checks. Please try again shortly.');
    }

    // Verify the 192-bit status token first: token-invalid probes charge
    // the probe limiter (below) and never touch the success path; an
    // invalid-token flood must not burn writes or share any bucket with
    // legitimate receipt polls (every 15s). The token check is constant-time.
    const snap = await getFirestore().collection('orders').doc(docId).get();
    if (!snap.exists) {
      await chargeProbe();
      throw new HttpsError('not-found', 'Order status not available');
    }

    const data = snap.data() as Record<string, unknown>;
    if (!verifyStatusToken(data.statusToken, statusToken)) {
      await chargeProbe();
      throw new HttpsError('not-found', 'Order status not available');
    }

    // Audit M3 (review D2): token-valid polls charge NOTHING. The earlier
    // attempt kept a read-only check against the per-order bucket, but no
    // path increments that bucket anymore, so the ceiling could never
    // fire — a dead guard with false claims. The real bounds are token
    // possession (192-bit per-order secret) plus function concurrency
    // (maxInstances 10); forged probes still pay the write-charged probe
    // limiter above. Do not re-add a per-poll charge without a charging
    // path that makes it live.

    return {
      success: true,
      ...serializeOrderStatus(data),
    };
  },
);
