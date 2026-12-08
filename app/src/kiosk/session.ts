// Kiosk session: the open menu section, per tab.
const CATEGORY = 'luna.category';
export const DEFAULT_CATEGORY = 'sulit_meals';

function get(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function set(key: string, value: string | null): void {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // Storage blocked: the choice lasts until the page changes.
  }
}

export const kioskSession = {
  category: (): string => get(CATEGORY) ?? DEFAULT_CATEGORY,
  setCategory: (id: string): void => set(CATEGORY, id),
  reset(): void {
    set(CATEGORY, null);
  },
};
