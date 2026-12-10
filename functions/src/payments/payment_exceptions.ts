import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { requireStaff } from '../util/security';
import { PAYMENT_EXCEPTIONS_COLLECTION, resolveException } from './paymongo';

export const PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT = 100;
/** Fallback scan page size when the composite index is not deployed. */
export const PAYMENT_EXCEPTIONS_FALLBACK_PAGE_SIZE = 200;
/** Hard cap on docs the fallback scan reads per list call. */
export const PAYMENT_EXCEPTIONS_FALLBACK_MAX_SCAN = 1000;

export interface PaymentExceptionDto {
  id: string;
  sessionId: string;
  paymentId: string;
  orderDocId: string;
  referenceNumber: string;
  paidCentavos: number | null;
  expectedCentavos: number | null;
  reason: string;
  source: string;
  status: string;
  lastSeenAt: string;
  expireAt: string;
}

function exceptionTimeMs(data: Record<string, any>): number {
  const raw = data?.lastSeenAt;
  if (raw && typeof raw === 'object' && typeof raw.toDate === 'function') {
    const ms = raw.toDate().getTime();
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

/**
 * Lists `paymentExceptions` for staff review. Defaults to OPEN exceptions
 * (verified money that could not attach to an order) newest-first; pass a
 * different `status` to review RESOLVED entries. Ordering is by `lastSeenAt`
 * (written as ISO by `recordPaymentException`); a bounded in-memory sort
 * keeps this usable before any composite index exists.
 */
export function paymentExceptionListQuery(
  col: { where: Function; orderBy: Function },
  status: string,
  limit: number,
): unknown {
  if (status === 'ALL') return col.orderBy('lastSeenAt', 'desc').limit(limit);
  return col.where('status', '==', status).orderBy('lastSeenAt', 'desc').limit(limit);
}

/** Normalizes a paymentExceptions document into a DTO, never echoing raw Firestore values. */
export function normalizePaymentExceptionDoc(id: string, data: Record<string, any> | undefined): PaymentExceptionDto {
  const d = data ?? {};
  const str = (v: unknown, max = 300): string => (typeof v === 'string' ? v.slice(0, max) : '');
  const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const lastSeenAt = typeof d.lastSeenAt === 'string' ? d.lastSeenAt : '';
  const expireAtRaw = d.expireAt;
  const expireAt = expireAtRaw && typeof expireAtRaw.toDate === 'function'
    ? expireAtRaw.toDate().toISOString()
    : typeof expireAtRaw === 'string' ? expireAtRaw : '';
  return {
    id,
    sessionId: str(d.sessionId, 128),
    paymentId: str(d.paymentId, 128),
    orderDocId: str(d.orderDocId, 128),
    referenceNumber: str(d.referenceNumber, 128),
    paidCentavos: numOrNull(d.paidCentavos),
    expectedCentavos: numOrNull(d.expectedCentavos),
    reason: str(d.reason),
    source: str(d.source, 32),
    status: str(d.status, 32) || 'OPEN',
    lastSeenAt,
    expireAt,
  };
}

/**
 * Staff-only reader for the reconciliation queue written by
 * `recordPaymentException` (in `./paymongo`). Bounded to
 * `PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT` docs and newest-first; falls back to a
 * bounded scan + in-memory sort when the composite index is not deployed
 * yet. Lives in its own secret-free file so a PayMongo secret outage cannot
 * take down the reconciliation reader: it reads no secret.
 */
// 120s: the fallback pages up to 1000 docs on a cold instance; the staff
// clients allow 60s (payments.ts, dashboard.ts), so the server outlives them.
export const getPaymentExceptions = onCall({ timeoutSeconds: 120 }, async (request) => {
  requireStaff(request);
  const rawStatus = typeof request.data?.status === 'string' ? request.data.status.trim().toUpperCase() : 'OPEN';
  const status = rawStatus === 'RESOLVED' || rawStatus === 'ALL' ? rawStatus : 'OPEN';
  const rawLimit = request.data?.limit;
  const n = typeof rawLimit === 'number' ? rawLimit : Number(rawLimit);
  const limit = Number.isFinite(n) && n > 0
    ? Math.min(PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT, Math.max(1, Math.trunc(n)))
    : PAYMENT_EXCEPTIONS_MAX_LIST_LIMIT;

  const col = getFirestore().collection(PAYMENT_EXCEPTIONS_COLLECTION);
  const matches = (data: Record<string, any>): boolean => {
    if (status === 'ALL') return true;
    const s = typeof data.status === 'string' && data.status.length > 0 ? data.status : 'OPEN';
    return s === status;
  };

  let docs: { id: string; data(): Record<string, any> | undefined }[] = [];
  try {
    const query = paymentExceptionListQuery(col as never, status, limit) as { get(): Promise<{ docs: typeof docs }> };
    const snap = await query.get();
    docs = snap.docs as typeof docs;
  } catch (err: any) {
    // No composite index yet: page the newest-first scan until `limit`
    // matches are collected (or the scan cap is hit), so older OPEN
    // exceptions are not starved by a newest-400 window full of RESOLVED
    // rows. The composite index + TTL deploy remains the durable fix
    // (see docs/DEPLOYMENT_STATE.md §8); this keeps the queue usable until then.
    if (err?.code !== 9 && err?.code !== 'failed-precondition' && !String(err?.message ?? '').toLowerCase().includes('requires an index')) {
      throw err;
    }
    logger.warn('paymentExceptions composite index missing; falling back to paged lastSeenAt scan. Run `firebase deploy --only firestore:indexes` to enable indexed status filtering.');
    docs = [];
    let scanned = 0;
    let cursor: { id: string; data(): Record<string, any> | undefined } | null = null;
    let capped = false;
    while (docs.length < limit && scanned < PAYMENT_EXCEPTIONS_FALLBACK_MAX_SCAN) {
      const pageSize = Math.min(PAYMENT_EXCEPTIONS_FALLBACK_PAGE_SIZE, PAYMENT_EXCEPTIONS_FALLBACK_MAX_SCAN - scanned);
      const base = col.orderBy('lastSeenAt', 'desc') as unknown as {
        limit(n: number): { get(): Promise<{ docs: typeof docs }> };
        startAfter(doc: unknown): {
          limit(n: number): { get(): Promise<{ docs: typeof docs }> };
        };
      };
      const snap: { docs: typeof docs } = cursor ? await base.startAfter(cursor).limit(pageSize).get() : await base.limit(pageSize).get();
      if (snap.docs.length === 0) break;
      scanned += snap.docs.length;
      for (const doc of snap.docs) {
        if (matches(doc.data() ?? {})) {
          docs.push(doc);
          if (docs.length >= limit) break;
        }
      }
      if (snap.docs.length < pageSize) break;
      cursor = snap.docs[snap.docs.length - 1];
      if (docs.length < limit && scanned >= PAYMENT_EXCEPTIONS_FALLBACK_MAX_SCAN) capped = true;
    }
    if (capped) {
      logger.warn('getPaymentExceptions fallback scan capped before collecting limit matches', { status, limit, scanned });
    }
  }
  docs.sort((a, b) => exceptionTimeMs(b.data() ?? {}) - exceptionTimeMs(a.data() ?? {}));
  return {
    success: true,
    exceptions: docs.slice(0, limit).map((doc) => normalizePaymentExceptionDoc(doc.id, doc.data())),
  };
});

/** Marks one OPEN exception RESOLVED (staff only); RESOLVED is terminal for the writer. */
export const resolvePaymentException = onCall({ timeoutSeconds: 120 }, async (request) => {
  const uid = requireStaff(request);
  const sessionId = typeof request.data?.sessionId === 'string' ? request.data.sessionId.trim().slice(0, 128) : '';
  if (!sessionId) throw new HttpsError('invalid-argument', 'sessionId is required');
  const count = Number(request.data?.count);
  const countN = Number.isFinite(count) && count > 0 && count <= 20 ? Math.trunc(count) : 1;
  const outcome = await resolveException(getFirestore(), sessionId, uid);
  if (outcome.status === 'not-found' || outcome.status === 'missing-session') {
    throw new HttpsError('not-found', 'Payment exception not found');
  }
  return { success: true, status: outcome.status, sessionId, count: countN };
});
