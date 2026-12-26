import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getFirestore, FieldValue, FieldPath, Timestamp } from 'firebase-admin/firestore';
import * as logger from 'firebase-functions/logger';
import * as crypto from 'crypto';
import { isMissingIndexError } from '../util';
import { telegramToken, telegramChatIds } from '../secrets';
import { sendToAll, hasTelegramConfig, isPermanentTelegramError } from '../telegram_api';
import {
  cleanStr,
  optStr,
  validDocId,
  requireStaffAsync,
  clientIpFromRequest,
  enforceFixedWindowRateLimit,
  releaseWindowSlot,
  verifySessionNotRevoked,
} from '../util/security';

export const FEEDBACK_COLLECTION = 'customer_feedback';
export const FEEDBACK_CATEGORIES = ['bug', 'idea', 'menu'] as const;
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];
export const FEEDBACK_STATUSES = ['open', 'done'] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

export const FEEDBACK_RATE_WINDOW_MS = 10 * 60 * 1000;
export const FEEDBACK_RATE_MAX = 5;
/** Shared ceiling for all no-IP-derivable callers (D2): bounds a key-rotating flood while staying far above legitimate no-IP note volume. */
export const FEEDBACK_NOIP_CEILING_MAX = 60;
export const FEEDBACK_MIN_MESSAGE = 3;
export const FEEDBACK_MAX_MESSAGE = 500;
export const FEEDBACK_MAX_LIST_LIMIT = 200;
export const FEEDBACK_FALLBACK_MAX_SCAN = 1000;
const FEEDBACK_FALLBACK_PAGE_SIZE = 200;
/** Bounded retries for notes whose first Telegram delivery failed transiently. */
export const FEEDBACK_TELEGRAM_MAX_ATTEMPTS = 5;
export const FEEDBACK_TELEGRAM_SCAN_LIMIT = 50;
/**
 * Total undelivered notes one sweep may scan while paging past exhausted
 * (attempt-capped) or too-fresh notes to find retryable ones. Without the
 * paging, the first 50 by document order would occupy every sweep forever
 * once 50 notes exhaust their attempts (they stay `telegramSent: false`).
 */
export const FEEDBACK_RECONCILE_MAX_SCAN = 500;
/** A note younger than this may still be mid-delivery in submitFeedback. */
export const FEEDBACK_RETRY_MIN_AGE_MS = 2 * 60 * 1000;
/**
 * Wall-clock budget for one sweep. Each note can take ~31.5s worst-case
 * (3 × 10s Telegram timeout + backoff) during an outage, so the 50-note scan
 * could otherwise run ~26 minutes past the 540s function timeout; notes not
 * yet attempted keep their attempt count for the next sweep.
 */
export const FEEDBACK_RECONCILE_BUDGET_MS = 480_000;
/** Backoff for persisting `telegramSent` after a successful send (mirrors orders/send_notification.ts). */
export const FEEDBACK_TELEGRAM_PERSIST_BACKOFF_MS: readonly number[] = [0, 250, 500, 1000];
/**
 * Resolved notes expire 180 days after resolution (TTL override on
 * `customer_feedback.expireAt` in firestore.indexes.json, deployed with the
 * coordinated indexes deploy). Open notes carry no `expireAt`, so the TTL
 * never deletes a note staff has not finished with; re-opening clears it.
 */
export const FEEDBACK_RESOLVED_TTL_MS = 180 * 24 * 60 * 60 * 1000;

/** Short hash of a rate-bucket scope so raw client identifiers never land in bucket keys. */
export function hashRateKeyPart(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
}

/**
 * Retries an update with backoff (same schedule the order-notification
 * path uses) and returns true on the first success. Without this, a
 * transient Firestore failure in the seconds after a successful Telegram
 * send left the note `telegramSent: false` and the reconciler re-sent the
 * full note to every chat.
 */
export async function persistWithBackoff(
  update: () => Promise<unknown>,
  backoffMs: readonly number[] = FEEDBACK_TELEGRAM_PERSIST_BACKOFF_MS,
): Promise<boolean> {
  const delays = backoffMs.length > 0 ? backoffMs : [0];
  for (const delay of delays) {
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      await update();
      return true;
    } catch {
      // Fall through to the next backoff attempt.
    }
  }
  return false;
}

function normalizeDeliveredChatIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(new Set(raw.filter((id): id is string => typeof id === 'string' && id.length > 0)));
}

const CATEGORY_SET = new Set<string>(FEEDBACK_CATEGORIES);
const STATUS_SET = new Set<string>(FEEDBACK_STATUSES);

const CATEGORY_LABELS: Record<FeedbackCategory, string> = {
  bug: 'Something broke',
  idea: 'Idea / tweak',
  menu: 'Menu wish',
};

export interface ValidatedFeedbackPayload {
  category: FeedbackCategory;
  message: string;
  contact: string;
  page: string;
  orderNumber: string;
  viewport: string;
}

export interface FeedbackNoteDto {
  id: string;
  category: FeedbackCategory;
  message: string;
  contact: string;
  page: string;
  orderNumber: string;
  viewport: string;
  status: FeedbackStatus;
  telegramSent: boolean;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

export function validateFeedbackInput(raw: unknown): {
  honeypot: boolean;
  payload?: ValidatedFeedbackPayload;
} {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const website = optStr(d.website, 120);
  if (website.length > 0) {
    return { honeypot: true };
  }

  const categoryRaw = cleanStr(d.category, 16, 'category').toLowerCase();
  if (!CATEGORY_SET.has(categoryRaw)) {
    throw new HttpsError('invalid-argument', 'Invalid feedback category');
  }

  const message = cleanStr(d.message, FEEDBACK_MAX_MESSAGE, 'message');
  if (message.length < FEEDBACK_MIN_MESSAGE) {
    throw new HttpsError('invalid-argument', 'Please write a short note (at least 3 characters)');
  }

  return {
    honeypot: false,
    payload: {
      category: categoryRaw as FeedbackCategory,
      message,
      contact: optStr(d.contact, 120),
      page: optStr(d.page, 160),
      orderNumber: optStr(d.orderNumber, 40),
      viewport: optStr(d.viewport, 32),
    },
  };
}

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * A client-generated key for one note submission. Clients reuse the same key
 * when retrying an unchanged note (e.g. after a client-side timeout while the
 * server was still delivering to Telegram), so a retry dedupes instead of
 * writing a second note. Invalid/missing keys simply opt out (legacy clients).
 */
export function parseFeedbackIdempotencyKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim();
  return IDEMPOTENCY_KEY_RE.test(key) ? key : null;
}

/** Deterministic document ID for an idempotency key; the key itself is never stored. */
export function feedbackIdempotencyDocId(key: string): string {
  return crypto.createHash('sha256').update(`luna-feedback-v1:${key}`).digest('hex');
}

/**
 * Binds an idempotency key to one exact payload so key reuse with different
 * content is rejected. `viewport` is deliberately excluded: it is volatile
 * metadata (keyboard/rotation between retries), not note content, and
 * including it would mint a fresh key on exactly the retry this dedupes.
 */
export function feedbackPayloadFingerprint(payload: ValidatedFeedbackPayload): string {
  const canonical = JSON.stringify([
    payload.category,
    payload.message,
    payload.contact,
    payload.page,
    payload.orderNumber,
  ]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function clampFeedbackLimit(raw: unknown): number {
  if (raw == null) return 100;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return 100;
  return Math.min(FEEDBACK_MAX_LIST_LIMIT, Math.max(1, Math.trunc(n)));
}

export function formatFeedbackTelegramMessage(note: ValidatedFeedbackPayload): string {
  const label = CATEGORY_LABELS[note.category];
  const lines = [
    `NEW CUSTOMER NOTE · ${label}`,
    '',
    note.message,
    '',
    `From: ${note.contact || 'Anonymous'}`,
  ];
  if (note.page) lines.push(`Page: ${note.page}`);
  if (note.orderNumber) lines.push(`Order: ${note.orderNumber}`);
  if (note.viewport) lines.push(`Screen: ${note.viewport}`);
  return lines.join('\n');
}

function toIsoTimestamp(value: unknown, fallbackIso: unknown): string {
  if (value && typeof (value as { toDate?: unknown }).toDate === 'function') {
    const dt = (value as { toDate: () => Date }).toDate();
    if (dt instanceof Date && !Number.isNaN(dt.getTime())) return dt.toISOString();
  }
  if (typeof fallbackIso === 'string' && fallbackIso.trim().length > 0) {
    return fallbackIso.trim();
  }
  return '';
}

export function normalizeFeedbackDoc(id: string, data: Record<string, unknown> | undefined): FeedbackNoteDto {
  const d = data || {};
  const rawCategory = String(d.category || 'idea').toLowerCase();
  const category: FeedbackCategory = CATEGORY_SET.has(rawCategory)
    ? (rawCategory as FeedbackCategory)
    : 'idea';
  const rawStatus = String(d.status || 'open').toLowerCase();
  const status: FeedbackStatus = STATUS_SET.has(rawStatus)
    ? (rawStatus as FeedbackStatus)
    : 'open';
  const resolvedAt = toIsoTimestamp(d.resolvedAt, d.resolvedAtIso);
  return {
    id,
    category,
    message: typeof d.message === 'string' ? d.message : '',
    contact: typeof d.contact === 'string' ? d.contact : '',
    page: typeof d.page === 'string' ? d.page : '',
    orderNumber: typeof d.orderNumber === 'string' ? d.orderNumber : '',
    viewport: typeof d.viewport === 'string' ? d.viewport : '',
    status,
    telegramSent: d.telegramSent === true,
    createdAt: toIsoTimestamp(d.createdAt, d.createdAtIso),
    resolvedAt: resolvedAt || null,
    resolvedBy: typeof d.resolvedBy === 'string' && d.resolvedBy.trim() ? d.resolvedBy.trim() : null,
  };
}

export function parseTelegramChatIds(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Detects Firestore missing-composite-index errors (gRPC code 9 / failed-precondition). Shared impl in `../util`; re-exported for the existing import surface (and its tests). */
export { isMissingIndexError } from '../util';

export interface FeedbackQueryDoc {
  id: string;
  data(): Record<string, unknown> | undefined;
}

export interface FeedbackCollectionLike {
  where(field: string, op: '==', value: string): {
    orderBy(field: string, dir: 'desc'): {
      limit(n: number): { get(): Promise<{ docs: FeedbackQueryDoc[] }> };
    };
  };
  orderBy(field: string, dir: 'desc'): {
    limit(n: number): { get(): Promise<{ docs: FeedbackQueryDoc[] }> };
    startAfter(doc: FeedbackQueryDoc): {
      limit(n: number): { get(): Promise<{ docs: FeedbackQueryDoc[] }> };
    };
  };
}

/**
 * Fetches customer feedback notes for a status filter, gracefully degrading to
 * a bounded single-field `createdAt desc` scan if the `(status, createdAt)`
 * composite index has not been deployed yet.
 */
export async function fetchFeedbackNotesList(
  col: FeedbackCollectionLike,
  statusFilter: 'all' | FeedbackStatus,
  limit: number,
): Promise<FeedbackNoteDto[]> {
  if (statusFilter === 'all') {
    const snap = await col.orderBy('createdAt', 'desc').limit(limit).get();
    return snap.docs.map((doc) => normalizeFeedbackDoc(doc.id, doc.data()));
  }
  try {
    const snap = await col
      .where('status', '==', statusFilter)
      .orderBy('createdAt', 'desc')
      .limit(limit)
      .get();
    return snap.docs.map((doc) => normalizeFeedbackDoc(doc.id, doc.data()));
  } catch (err) {
    if (!isMissingIndexError(err)) throw err;
    logger.warn(
      'customer_feedback composite index missing; falling back to paged createdAt scan. Run `firebase deploy --only firestore:indexes` to enable indexed status filtering.',
    );
    const matched: FeedbackNoteDto[] = [];
    let scanned = 0;
    let cursor: FeedbackQueryDoc | null = null;
    while (matched.length < limit && scanned < FEEDBACK_FALLBACK_MAX_SCAN) {
      const pageSize = Math.min(FEEDBACK_FALLBACK_PAGE_SIZE, FEEDBACK_FALLBACK_MAX_SCAN - scanned);
      const base = col.orderBy('createdAt', 'desc');
      const snap: { docs: FeedbackQueryDoc[] } = cursor
        ? await base.startAfter(cursor).limit(pageSize).get()
        : await base.limit(pageSize).get();
      if (snap.docs.length === 0) break;
      scanned += snap.docs.length;
      for (const doc of snap.docs) {
        const note = normalizeFeedbackDoc(doc.id, doc.data());
        if (note.status === statusFilter) {
          matched.push(note);
          if (matched.length >= limit) break;
        }
      }
      if (snap.docs.length < pageSize) break;
      cursor = snap.docs[snap.docs.length - 1];
    }
    return matched;
  }
}

export interface FeedbackTelegramDelivery {
  sent: boolean;
  deliveredChatIds: string[];
}

/**
 * Delivers a customer feedback note via the shared resilient Telegram
 * pipeline, reporting which chats received it. `skipChatIds` are chats a
 * previous attempt already delivered to (persisted on the note), so a
 * retry only sends to the chats that have not seen the note yet. A
 * resolved send counts as complete when the merged delivered set is
 * non-empty: every non-skipped chat succeeded on this attempt and every
 * skipped chat succeeded on an earlier one.
 */
export async function deliverFeedbackTelegramDetailed(
  note: ValidatedFeedbackPayload,
  noteId: string,
  send: typeof sendToAll = sendToAll,
  skipChatIds: string[] = [],
): Promise<FeedbackTelegramDelivery> {
  const previouslyDelivered = normalizeDeliveredChatIds(skipChatIds);
  try {
    const res = await send(formatFeedbackTelegramMessage(note), {
      parse_mode: undefined,
      skipChatIds: previouslyDelivered,
    });
    const deliveredChatIds = Array.from(
      new Set([...previouslyDelivered, ...normalizeDeliveredChatIds(res?.deliveredChatIds)]),
    );
    return { sent: deliveredChatIds.length > 0, deliveredChatIds };
  } catch (err: any) {
    const deliveredChatIds = Array.from(
      new Set([...previouslyDelivered, ...normalizeDeliveredChatIds(err?.deliveredChatIds)]),
    );
    logger.warn('submitFeedback Telegram delivery failed', {
      noteId,
      error: String(err?.message || err || 'unknown'),
    });
    // Partial delivery with a transient failure: another chat may still
    // succeed on retry, so the note must stay `telegramSent: false` (the
    // reconciler re-sends, bounded by the attempt cap). Only a
    // permanent-only partial failure is terminal — retrying could never
    // reach the failed chats.
    if (!isPermanentTelegramError(err)) return { sent: false, deliveredChatIds };
    return { sent: deliveredChatIds.length > 0, deliveredChatIds };
  }
}

/** Delivers a customer feedback note via the shared resilient Telegram pipeline. */
export async function deliverFeedbackTelegram(
  note: ValidatedFeedbackPayload,
  noteId: string,
  send: typeof sendToAll = sendToAll,
): Promise<boolean> {
  return (await deliverFeedbackTelegramDetailed(note, noteId, send)).sent;
}

export interface FeedbackReconcileDoc {
  id: string;
  ref: { update(patch: Record<string, unknown>): Promise<unknown> };
  data(): Record<string, unknown> | undefined;
}

export interface FeedbackReconcilePage {
  get(): Promise<{ docs: FeedbackReconcileDoc[] }>;
}

export interface FeedbackReconcileLimitedQuery {
  limit(n: number): FeedbackReconcilePage;
}

export interface FeedbackReconcileQuery extends FeedbackReconcileLimitedQuery {
  orderBy(field: string | FieldPath, dir?: 'asc' | 'desc'): FeedbackReconcileQuery;
  startAfter(doc: FeedbackReconcileDoc): FeedbackReconcileLimitedQuery;
}

export interface FeedbackReconcileDb {
  collection(name: string): {
    where(field: string, op: '==', value: boolean): FeedbackReconcileQuery;
  };
}

/**
 * Retries Telegram delivery for notes still flagged `telegramSent: false`
 * (mirrors the order-notification reconciler). Bounded by scan limit and a
 * per-note attempt cap so a permanently broken bot cannot loop forever;
 * staff see the undelivered state as a badge in the Notes screen.
 */
export async function reconcileUndeliveredFeedback(
  db: FeedbackReconcileDb,
  opts: {
    nowMs?: number;
    maxAttempts?: number;
    limit?: number;
    maxScan?: number;
    minAgeMs?: number;
    budgetMs?: number;
    clock?: () => number;
    send?: typeof sendToAll;
    hasConfig?: () => boolean;
    persistBackoffMs?: readonly number[];
  } = {},
): Promise<{ checked: number; retried: number; sent: number; failed: number }> {
  const empty = { checked: 0, retried: 0, sent: 0, failed: 0 };
  if (!(opts.hasConfig ?? hasTelegramConfig)()) {
    logger.warn('reconcileUndeliveredFeedback: Telegram config missing; skipping');
    return empty;
  }
  const nowMs = opts.nowMs ?? Date.now();
  const clock = opts.clock ?? Date.now;
  const budgetMs = opts.budgetMs ?? FEEDBACK_RECONCILE_BUDGET_MS;
  const startedAtMs = clock();
  const maxAttempts = opts.maxAttempts ?? FEEDBACK_TELEGRAM_MAX_ATTEMPTS;
  const minAgeMs = opts.minAgeMs ?? FEEDBACK_RETRY_MIN_AGE_MS;
  const limit = Math.max(1, Math.trunc(opts.limit ?? FEEDBACK_TELEGRAM_SCAN_LIMIT));
  const maxScan = Math.max(limit, Math.trunc(opts.maxScan ?? FEEDBACK_RECONCILE_MAX_SCAN));
  const pageSize = Math.min(limit, maxScan);

  let checked = 0;
  let retried = 0;
  let sent = 0;
  let failed = 0;
  // Page past exhausted/fresh notes with a cursor (bounded scan) instead of
  // re-reading the same first page forever: once ~pageSize undeliverable
  // notes exist, a single limited query would starve every retryable note
  // behind them.
  let scanned = 0;
  let lastDoc: FeedbackReconcileDoc | null = null;
  let budgetExhausted = false;
  while (retried < limit && scanned < maxScan && !budgetExhausted) {
    // Explicit document-ID order binds the startAfter cursor: without an
    // orderBy the builder has no field order to bind the cursor value to
    // (mirrors the unpaid-expiry sweep, expire_unpaid.ts).
    const query: FeedbackReconcileQuery = db
      .collection(FEEDBACK_COLLECTION)
      .where('telegramSent', '==', false)
      .orderBy(FieldPath.documentId());
    const paged: FeedbackReconcileLimitedQuery = lastDoc ? query.startAfter(lastDoc) : query;
    const snap = await paged.limit(Math.min(pageSize, maxScan - scanned)).get();
    if (!snap.docs.length) break;
    for (const doc of snap.docs) {
      scanned += 1;
      const data = doc.data();
      const note = normalizeFeedbackDoc(doc.id, data);
      const attempts = typeof data?.telegramAttempts === 'number' ? (data.telegramAttempts as number) : 0;
      if (attempts >= maxAttempts) continue;
      const createdMs = Date.parse(note.createdAt);
      if (Number.isFinite(createdMs) && nowMs - createdMs < minAgeMs) continue;
      // Stop starting new notes past the budget so the sweep always returns
      // (and persists the attempts it made) before the platform timeout.
      if (clock() - startedAtMs > budgetMs) {
        logger.warn('reconcileUndeliveredFeedback: time budget exhausted; deferring remaining notes to the next sweep', {
          elapsedMs: clock() - startedAtMs,
          budgetMs,
        });
        budgetExhausted = true;
        break;
      }
      checked += 1;
      retried += 1;
      const previouslyDelivered = normalizeDeliveredChatIds(data?.telegramDeliveredChatIds);
      const delivery = await deliverFeedbackTelegramDetailed(note, doc.id, opts.send, previouslyDelivered);
      const patch: Record<string, unknown> = {
        telegramAttempts: attempts + 1,
        telegramLastAttemptAt: FieldValue.serverTimestamp(),
        telegramDeliveredChatIds: delivery.deliveredChatIds,
        ...(delivery.sent ? { telegramSent: true } : {}),
      };
      const persisted = await persistWithBackoff(() => doc.ref.update(patch), opts.persistBackoffMs);
      if (!persisted) {
        logger.warn('reconcileUndeliveredFeedback failed to persist attempt state after retries; recording delivered chats only', {
          noteId: doc.id,
        });
        // No single-shot: backoff it like the main patch (persistWithBackoff
        // consumes nothing per call), or a blip spanning the main loop also
        // loses the only duplicate-send guard.
        const recorded = await persistWithBackoff(
          () => doc.ref.update({ telegramDeliveredChatIds: delivery.deliveredChatIds }),
          opts.persistBackoffMs,
        );
        if (!recorded) {
          logger.warn('reconcileUndeliveredFeedback failed to record delivered chats', { noteId: doc.id });
        }
      }
      if (delivery.sent) sent += 1;
      else failed += 1;
      if (retried >= limit) break;
    }
    lastDoc = snap.docs[snap.docs.length - 1];
    if (snap.docs.length < pageSize) break;
  }
  return { checked, retried, sent, failed };
}

export const reconcileFeedbackTelegram = onSchedule(
  {
    schedule: 'every 10 minutes',
    timeZone: 'Asia/Manila',
    memory: '256MiB',
    timeoutSeconds: 540,
    // A long sweep must not overlap the next run and double-send.
    maxInstances: 1,
    secrets: [telegramToken, telegramChatIds],
  },
  async () => {
    const summary = await reconcileUndeliveredFeedback(getFirestore());
    if (summary.retried > 0) logger.info('Feedback Telegram reconciliation completed', summary);
  },
);

export const submitFeedback = onCall(
  { secrets: [telegramToken, telegramChatIds], timeoutSeconds: 120 },
  async (request) => {
    const role = (request.auth?.token as { role?: unknown } | undefined)?.role;
    const isStaff = Boolean(request.auth?.uid) && (role === 'staff' || role === 'admin');
    // A staff claim here only buys the rate-limit exemption below, so re-verify
    // the live session like every other staff-privilege path does — otherwise a
    // demoted/deleted staffer keeps submitting rate-limit-free until the ID
    // token expires (~1h), because the revocation re-check that would reject
    // the token never runs. Fail closed on inconclusive checks (audit M1
    // sweep, review D1): a write callable's only staff privilege must not
    // ride unverified claims through an Auth outage.
    if (isStaff) await verifySessionNotRevoked(request, { failClosedOnInconclusive: true });
    const rawClientIp = clientIpFromRequest(request.rawRequest);
    // M7: when no IP is derivable, scope the bucket by the request's own
    // idempotency key (already mandatory-shaped when present) so one
    // mis-proxied source cannot exhaust the shared 'unknown' bucket for
    // every no-IP caller; fall back to 'unknown' only when there is no key.
    const idempotencyKeyForRate = parseFeedbackIdempotencyKey(
      (request.data as Record<string, unknown> | undefined)?.idempotencyKey,
    );
    const clientIp = rawClientIp || (idempotencyKeyForRate
      ? `noip:${hashRateKeyPart(idempotencyKeyForRate)}`
      : 'unknown');

    // Charge before validating or reading Firestore (mirrors placeOrder /
    // createCheckoutSession): malformed-payload floods and idempotency-key
    // probing must cost budget, not run free. A retry that dedupes against an
    // already-saved note refunds its slot below, so timed-out-but-saved
    // submissions still cannot duplicate or crowd out a note. The honeypot
    // path below deliberately keeps its charge: a bot that trips the
    // honeypot has spent budget for a guaranteed no-op, and refunding it
    // would make honeypot probing free.
    const rateLimitKey = `feedback:${clientIp}`;
    // D2: a no-IP bucket keyed on the client-minted idempotency key opens a
    // fresh bucket per distinct submission, and rotating keys is free for an
    // attacker (kiosk feedback mints a key per distinct note), so the scoped
    // bucket alone removes the flood brake. Charge a shared no-IP ceiling
    // alongside it, sized so legitimate no-IP traffic (one note per shopper
    // per 10 min) plus retries never trip it while a flood is still capped.
    const noIpCeilingKey = !rawClientIp ? `feedback:noip-ceiling` : null;
    let rateCharged = false;
    let reservedWindowStart: number | undefined;
    let ceilingCharged = false;
    let ceilingWindowStart: number | undefined;
    if (!isStaff) {
      if (noIpCeilingKey) {
        ceilingWindowStart = await enforceFixedWindowRateLimit(
          noIpCeilingKey,
          FEEDBACK_NOIP_CEILING_MAX,
          FEEDBACK_RATE_WINDOW_MS,
        );
        ceilingCharged = true;
      }
      reservedWindowStart = await enforceFixedWindowRateLimit(
        rateLimitKey,
        FEEDBACK_RATE_MAX,
        FEEDBACK_RATE_WINDOW_MS,
      );
      rateCharged = true;
    }
    // Window-scoped: a retry deduped in a later window refunds nothing.
    const refundRateSlot = async (): Promise<void> => {
      if (!rateCharged) return;
      rateCharged = false;
      // rateCharged implies the charge above ran and stamped the window.
      await releaseWindowSlot(rateLimitKey, FEEDBACK_RATE_WINDOW_MS, reservedWindowStart as number).catch((e) => {
        logger.warn(`Feedback rate-slot refund failed for ${rateLimitKey}; shared-IP callers may see a spurious lockout until the window lapses`, e);
      });
      if (ceilingCharged && noIpCeilingKey) {
        ceilingCharged = false;
        await releaseWindowSlot(noIpCeilingKey, FEEDBACK_RATE_WINDOW_MS, ceilingWindowStart as number).catch((e) => {
          logger.warn(`Feedback no-IP ceiling refund failed; callers may see a spurious lockout until the window lapses`, e);
        });
      }
    };

    const validated = validateFeedbackInput(request.data);
    if (validated.honeypot || !validated.payload) {
      return { success: true, id: 'accepted', telegramSent: false };
    }

    const db = getFirestore();
    const nowIso = new Date().toISOString();
    const idempotencyKey = parseFeedbackIdempotencyKey(
      (request.data as Record<string, unknown> | undefined)?.idempotencyKey,
    );
    const fingerprint = idempotencyKey ? feedbackPayloadFingerprint(validated.payload) : null;
    const docRef = idempotencyKey
      ? db.collection(FEEDBACK_COLLECTION).doc(feedbackIdempotencyDocId(idempotencyKey))
      : db.collection(FEEDBACK_COLLECTION).doc();

    const duplicateResult = async (snap?: FirebaseFirestore.DocumentSnapshot): Promise<{ success: true; id: string; telegramSent: boolean; duplicate: true }> => {
      const data = (snap ?? (await docRef.get())).data();
      if (data?.idempotencyFingerprint !== fingerprint) {
        throw new HttpsError('invalid-argument', 'Idempotency key was already used for a different note');
      }
      await refundRateSlot();
      return { success: true, id: docRef.id, telegramSent: data?.telegramSent === true, duplicate: true };
    };

    // A retry of an already-saved note returns it untouched and refunds its
    // rate-limit slot (above), so a client timeout cannot duplicate the note.
    // The snapshot already read here is passed into duplicateResult so the
    // common timeout-retry costs one read, not two (audit 2026-12-13).
    if (idempotencyKey) {
      const existing = await docRef.get();
      if (existing.exists) return duplicateResult(existing);
    }

    try {
      await docRef.create({
        ...validated.payload,
        status: 'open',
        telegramSent: false,
        telegramAttempts: hasTelegramConfig() ? 1 : 0,
        ...(fingerprint ? { idempotencyFingerprint: fingerprint } : {}),
        createdAt: FieldValue.serverTimestamp(),
        createdAtIso: nowIso,
        resolvedAt: null,
        resolvedAtIso: null,
        resolvedBy: null,
      });
    } catch (err: any) {
      const alreadyExists = err?.code === 6 || err?.code === 'already-exists' || /already exists/i.test(String(err?.message || ''));
      if (idempotencyKey && alreadyExists) return duplicateResult();
      throw err;
    }

    let telegramSent = false;
    if (hasTelegramConfig()) {
      const delivery = await deliverFeedbackTelegramDetailed(validated.payload, docRef.id);
      telegramSent = delivery.sent;
      if (telegramSent) {
        const persisted = await persistWithBackoff(() =>
          docRef.update({ telegramSent: true, telegramDeliveredChatIds: delivery.deliveredChatIds }),
        );
        if (!persisted) {
          logger.warn('submitFeedback failed to persist telegramSent after retries; recording delivered chats only', {
            noteId: docRef.id,
          });
          // No single-shot (see reconcile path): retry the duplicate-send
          // guard write on the same schedule before giving up.
          const recorded = await persistWithBackoff(
            () => docRef.update({ telegramDeliveredChatIds: delivery.deliveredChatIds }),
          );
          if (!recorded) {
            logger.warn('submitFeedback failed to record delivered chats', { noteId: docRef.id });
          }
        }
      } else if (delivery.deliveredChatIds.length > 0) {
        // Partial transient delivery: record which chats already received
        // the note so the reconciler's retry skips them instead of
        // duplicating the alert in those chats.
        const persisted = await persistWithBackoff(() =>
          docRef.update({ telegramDeliveredChatIds: delivery.deliveredChatIds }),
        );
        if (!persisted) {
          logger.warn('submitFeedback failed to record delivered chats after retries', {
            noteId: docRef.id,
          });
        }
      }
    }

    return { success: true, id: docRef.id, telegramSent };
  },
);

// 120s vs the client deadline (notes.ts staffCall timeoutSecs: 150): the
// client outlives the server by an RTT margin, so a slow-but-completing
// response is not discarded. The list scan stays bounded either way.
export const getCustomerFeedback = onCall({ timeoutSeconds: 120 }, async (request) => {
  await requireStaffAsync(request);
  const rawStatus = typeof request.data?.status === 'string'
    ? request.data.status.trim().toLowerCase()
    : 'all';
  if (rawStatus !== 'all' && !STATUS_SET.has(rawStatus)) {
    throw new HttpsError('invalid-argument', 'Invalid status filter');
  }
  const limit = clampFeedbackLimit(request.data?.limit);

  const db = getFirestore();
  const col = db.collection(FEEDBACK_COLLECTION);
  // Probe one extra note past `limit` so the count derivation below can
  // tell "exactly `limit` exist" from "`limit` more exist" — the old
  // `notes.length >= limit` test paid both count aggregations on every
  // exactly-full page even when nothing older existed (the payments
  // reader got the same probe in PR #174). The extra doc is sliced off
  // before returning and never reaches the client.
  const fetched = await fetchFeedbackNotesList(col, rawStatus as 'all' | FeedbackStatus, limit + 1);
  const hasMore = fetched.length > limit;
  const notes = hasMore ? fetched.slice(0, limit) : fetched;
  // Counts: when the full snapshot fits in the fetched page, derive them
  // from the page itself instead of paying two count aggregations per
  // fetch. A truncated page needs exact aggregations; a status-filtered
  // complete page still needs the other status aggregated, but its own
  // count comes from the page. The notes screen caches 5 min client-side,
  // so this only saves read volume on refreshes.
  let openCount = 0;
  let doneCount = 0;
  if (!hasMore) {
    for (const n of notes) {
      if (n.status === 'open') openCount += 1;
      else if (n.status === 'done') doneCount += 1;
    }
  }
  if (hasMore || rawStatus !== 'all') {
    // Exact counts whenever the page-derived numbers could be truncated.
    // A complete status-filtered page reuses its own count and aggregates
    // only the other status; otherwise aggregate both.
    const needOpen = hasMore || rawStatus !== 'open';
    const needDone = hasMore || rawStatus !== 'done';
    const [openAgg, doneAgg] = await Promise.all([
      needOpen ? col.where('status', '==', 'open').count().get() : null,
      needDone ? col.where('status', '==', 'done').count().get() : null,
    ]);
    if (openAgg) openCount = openAgg.data().count;
    if (doneAgg) doneCount = doneAgg.data().count;
  }

  return {
    success: true,
    notes,
    counts: {
      open: openCount,
      done: doneCount,
      total: openCount + doneCount,
    },
  };
});

// 120s: the client deadline is 150s (notes.ts) so the client outlives the server.
export const updateFeedbackStatus = onCall({ timeoutSeconds: 120 }, async (request) => {
  const uid = await requireStaffAsync(request, { failClosedOnInconclusive: true });
  const noteId = validDocId(request.data?.noteId, 'noteId');
  const status = cleanStr(request.data?.status, 16, 'status').toLowerCase();
  if (!STATUS_SET.has(status)) {
    throw new HttpsError('invalid-argument', 'Invalid status');
  }

  const db = getFirestore();
  const ref = db.collection(FEEDBACK_COLLECTION).doc(noteId);
  const resolvedAtIso = status === 'done' ? new Date().toISOString() : null;

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      throw new HttpsError('not-found', 'Note not found');
    }
    tx.update(ref, {
      status,
      resolvedAt: status === 'done' ? FieldValue.serverTimestamp() : null,
      resolvedAtIso,
      resolvedBy: status === 'done' ? uid : null,
      // TTL retention: resolved notes expire 180d after the resolve;
      // re-opening clears the expiry so the TTL never deletes live work.
      expireAt: status === 'done' ? Timestamp.fromMillis(Date.now() + FEEDBACK_RESOLVED_TTL_MS) : null,
    });
  });

  return { success: true, noteId, status };
});
