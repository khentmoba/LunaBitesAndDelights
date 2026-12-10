/** Philippines is UTC+8. Returns 'YYYY-MM-DD'. */
export function phtDateLabel(d = new Date()): string {
  const pht = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  const m = String(pht.getUTCMonth() + 1).padStart(2, "0");
  const day = String(pht.getUTCDate()).padStart(2, "0");
  return `${pht.getUTCFullYear()}-${m}-${day}`;
}

/**
 * Detects Firestore missing-composite-index errors (gRPC code 9 FAILED_PRECONDITION).
 * Shared by the callables that degrade to a bounded single-field scan until
 * their composite index deploys (feedbacks, KDS fast path; the payments
 * reader keeps its own inline twin).
 */
export function isMissingIndexError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = e.code;
  if (code === 9 || code === "9" || code === "failed-precondition" || code === "FAILED_PRECONDITION") {
    return true;
  }
  const msg = typeof e.message === "string" ? e.message.toLowerCase() : "";
  return msg.includes("requires an index") || msg.includes("failed_precondition");
}

/** Coerces a numeric field to a finite number, defaulting invalid/NaN values to 0. */
export function finiteNumber(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Composite item key including variant: 'Name (Variant)' or 'Name'. */
export function itemKey(name: string, variant?: string): string {
  return variant ? `${name} (${variant})` : name;
}

export interface ChannelBucket {
  revenue: number;
  count: number;
}

export interface ChannelBreakdown {
  walkIn: ChannelBucket;
  delivery: ChannelBucket;
  pickup: ChannelBucket;
  others: ChannelBucket;
}

export function emptyChannel(): ChannelBreakdown {
  const zero = () => ({ revenue: 0, count: 0 });
  return { walkIn: zero(), delivery: zero(), pickup: zero(), others: zero() };
}

/** Adds an order total to the matching channel bucket (Pickup default). */
export function addToChannel(
  b: ChannelBreakdown,
  orderType: string,
  amount: number
): void {
  const bucket =
    orderType === "Walk-In" ? b.walkIn :
    orderType === "Delivery" ? b.delivery :
    orderType === "Others" ? b.others : b.pickup;
  bucket.revenue += amount;
  bucket.count += 1;
}

/**
 * Returns false for cancelled orders and unpaid/failed GCash orders so
 * sales reports and analytics only count real revenue.
 */
export function isCountableOrder(data: Record<string, any> | undefined): boolean {
  if (!data) return false;
  if (data.status === "Cancelled") return false;
  const method = String(data.paymentMethod || "").toLowerCase();
  const paymentStatus = String(data.paymentStatus || "");
  if (method === "gcash" && paymentStatus !== "PAID") {
    return false;
  }
  return true;
}
