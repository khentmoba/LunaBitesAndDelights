// The order being built. Kept in
// sessionStorage so it survives moving between the kiosk pages in one tab.
import { formatPeso } from './format.ts';

export interface CartItem {
  id: string;
  menuItemId?: string;
  name: string;
  emoji: string;
  imageUrl: string;
  variant: string;
  price: number;
  quantity: number;
}

const KEY = 'luna.cart';
const EVENT = 'luna:cart';
export const MAX_ITEM_QTY = 99;
/** Server custom-item id shape; anything else is not a pin-able menuItemId. */
const CUSTOM_MENU_ITEM_ID_RE = /^custom_[a-z0-9_]{4,40}$/;

const clampQty = (q: number): number => Math.max(1, Math.min(MAX_ITEM_QTY, Math.trunc(q) || 1));

function isValidCartItem(v: unknown): v is CartItem {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === 'string' && o.id.length > 0 &&
    (o.menuItemId === undefined || typeof o.menuItemId === 'string') &&
    typeof o.name === 'string' && o.name.length > 0 &&
    typeof o.emoji === 'string' &&
    typeof o.imageUrl === 'string' &&
    typeof o.variant === 'string' &&
    typeof o.price === 'number' && Number.isFinite(o.price) && o.price >= 0 &&
    typeof o.quantity === 'number' && Number.isInteger(o.quantity) && o.quantity > 0 && o.quantity <= 99
  );
}

/**
 * Strip a non-`custom_…` menuItemId, keep the line: built-in producers stamp
 * catalog ids (`s1`, …) that are not pin-able server custom ids, and
 * already-stored carts may hold misshaped ids. Applied in both `read()` and
 * `write()` so stored state and merge identity stay stable across reloads;
 * the server gates the id again per line (`place_order.ts` fingerprint
 * helpers).
 */
function normalizeCartLine(line: CartItem): CartItem {
  if (line.menuItemId !== undefined && !CUSTOM_MENU_ITEM_ID_RE.test(line.menuItemId)) {
    const { menuItemId: _stripped, ...rest } = line;
    return rest;
  }
  return line;
}

function read(): CartItem[] {
  try {
    const raw = sessionStorage.getItem(KEY);
    const items: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(items)) return [];
    return items.filter(isValidCartItem).map(normalizeCartLine);
  } catch {
    return [];
  }
}

let storageWarned = false;

function write(items: CartItem[], opts: { warnOnPersistFailure?: boolean } = {}): void {
  const normalized = items.map(normalizeCartLine);
  // Storage blocked (private mode) or full: the cart lives for this page only.
  // Warn once per page load (only from cart-preserving writes like `add` /
  // `replace`, never from a `clear()` teardown) so the shopper knows a
  // reload starts an empty order instead of silently losing the cart.
  let persistFailed = false;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(normalized));
  } catch {
    persistFailed = true;
  }
  memory = normalized;
  if (persistFailed && opts.warnOnPersistFailure && !storageWarned) {
    storageWarned = true;
    try {
      void import('./snackbar').then(({ snack }) => {
        snack('Your order can’t be saved on this device — it will clear if this page reloads.', { seconds: 6 });
      }).catch(() => {});
    } catch {
      // Snack path unavailable: the in-memory cart still works for this page.
    }
  }
  window.dispatchEvent(new CustomEvent(EVENT));
}

let memory: CartItem[] | null = null;
const items = (): CartItem[] => memory ?? (memory = read());

if (typeof window !== 'undefined') {
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) {
      memory = null;
      window.dispatchEvent(new CustomEvent(EVENT));
    }
  });
}

export const cart = {
  items: (): readonly CartItem[] => items(),
  totalCount: (): number => items().reduce((s, i) => s + i.quantity, 0),
  totalPrice: (): number => items().reduce((s, i) => s + i.price * i.quantity, 0),

  /**
   * Same item identity adds to the existing line (capped at MAX_ITEM_QTY).
   * When both lines carry a pin-able `menuItemId`, the id + variant is the
   * identity: a staff rename of a custom item between two adds must merge
   * into one line (sync renames the stored line to match), not mint a second
   * line the shopper gets charged twice for. Lines without a pin-able id fall
   * back to name + variant + id-shape equality.
   */
  add(item: CartItem): void {
    const incoming = normalizeCartLine(item);
    const next = items().map((i) => normalizeCartLine({ ...i }));
    const existing = next.find((c) => {
      if (c.variant !== incoming.variant) return false;
      if (c.menuItemId && incoming.menuItemId) return c.menuItemId === incoming.menuItemId;
      return (c.menuItemId ?? '') === (incoming.menuItemId ?? '') && c.name === incoming.name;
    });
    if (existing) {
      existing.quantity = clampQty(existing.quantity + item.quantity);
      existing.price = item.price;
      if (incoming.menuItemId) existing.menuItemId = incoming.menuItemId;
      existing.name = incoming.name;
    } else {
      next.push({ ...incoming, quantity: clampQty(item.quantity) });
    }
    write(next, { warnOnPersistFailure: true });
  },

  remove(id: string): void {
    write(items().filter((c) => c.id !== id));
  },

  increment(id: string): void {
    write(items().map((c) => (c.id === id ? { ...c, quantity: clampQty(c.quantity + 1) } : c)));
  },

  decrement(id: string): void {
    const next: CartItem[] = [];
    for (const c of items()) {
      if (c.id !== id) next.push(c);
      else if (c.quantity > 1) next.push({ ...c, quantity: c.quantity - 1 });
    }
    write(next);
  },

  clear(): void {
    write([]);
  },

  replace(next: CartItem[]): void {
    write(next.map((c) => ({ ...c, quantity: clampQty(c.quantity) })), { warnOnPersistFailure: true });
  },

  /**
   * Runs now and after every change. Returns an unsubscribe that removes both
   * listeners; documents that are discarded automatically can ignore it.
   */
  subscribe(fn: () => void): () => void {
    const onStorage = (e: StorageEvent) => {
      if (e.key === KEY) {
        memory = null;
        fn();
      }
    };
    window.addEventListener(EVENT, fn);
    window.addEventListener('storage', onStorage);
    fn();
    return () => {
      window.removeEventListener(EVENT, fn);
      window.removeEventListener('storage', onStorage);
    };
  },
};

export const peso = (n: number): string => formatPeso(n);
