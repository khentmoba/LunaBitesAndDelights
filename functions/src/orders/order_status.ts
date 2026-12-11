import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import * as crypto from 'crypto';
import { clientIpFromRequest, enforceFixedWindowRateLimit } from '../util/security';

const DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const STATUS_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const STATUS_RATE_WINDOW_MS = 60 * 1000;
const STATUS_RATE_MAX = 240;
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

export const STATUS_DOC_KEY_PREFIX = 'order_status:doc:';

/**
 * Rate-limit bucket key for one token-valid poll against `docId` (pure,
 * testable). Keyed per order, not per IP (P2-2): receipt polls arrive
 * 15 s per tab, so 240/min per IP locks out only ~60 tabs sharing one
 * carrier-NAT/school/office address and breaks live status for everyone
 * on that IP. The doc id itself is not secret, but per-doc buckets bound
 * polling of one order without punishing neighbours; the pre-auth probe
 * ceiling above still bounds forged reads per IP.
 */
export function orderStatusRateKey(docId: string): string {
  return `${STATUS_DOC_KEY_PREFIX}${docId || 'unknown'}`;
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
  // 120s like every sibling callable: this does a rate-limit transaction
  // plus a read, and on a cold instance the 60s platform default can kill
  // the first receipt polls mid-flight. The client deadline is 60s
  // (receipt-status.ts), so the server outlives it.
  { timeoutSeconds: 120 },
  async (request) => {
    const d = (request.data ?? {}) as Record<string, unknown>;
    const docId = typeof d.docId === 'string' ? d.docId.trim() : '';
    const statusToken = typeof d.statusToken === 'string' ? d.statusToken.trim() : '';

    if (!DOC_ID_RE.test(docId) || !STATUS_TOKEN_RE.test(statusToken)) {
      throw new HttpsError('invalid-argument', 'Valid order reference and status token are required');
    }

    // The order read now precedes the pre-auth probe charge: legitimate
    // receipt polls (every 15s per tab) previously paid a per-IP probe
    // transaction plus the per-order transaction plus the read — two writes
    // per poll on shared carrier-NAT buckets. The probe limiter instead
    // charges only the token-invalid path (below), where it still bounds a
    // forged-token flood at 2400/min/IP; token-valid polls pay only the
    // per-order limiter. Trade-off: the read is no longer bounded by the
    // probe bucket up front — function concurrency (maxInstances 10) is the
    // bound until the probe charge fires, same as every other callable.
    const probeIp = clientIpFromRequest(request.rawRequest);
    // P3-4: with no derivable IP the probe bucket keys on docId rather than
    // one shared 'unknown' bucket, so a forged flood from any no-IP source
    // cannot 429 legitimate receipt polls behind the same misconfiguration.
    const chargeProbe = async (): Promise<void> => {
      const key = probeIp ? probeRateKey(probeIp) : probeRateKeyFor(docId);
      await enforceFixedWindowRateLimit(key, STATUS_PROBE_RATE_MAX, STATUS_RATE_WINDOW_MS);
    };

    // Verify the 192-bit status token before charging the success limiter: an
    // invalid-token flood must not burn writes or share the post-token bucket
    // with legitimate receipt polls (every 15s). The token check is constant-time.
    // The post-token bucket is keyed per order (P2-2), not per IP: shoppers
    // behind one carrier NAT share an IP, and 240/min ÷ 4 polls/min/tab locks
    // out ~60 legitimate tabs before `resource-exhausted` breaks the tracker.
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

    await enforceFixedWindowRateLimit(orderStatusRateKey(docId), STATUS_RATE_MAX, STATUS_RATE_WINDOW_MS);

    return {
      success: true,
      ...serializeOrderStatus(data),
    };
  },
);
