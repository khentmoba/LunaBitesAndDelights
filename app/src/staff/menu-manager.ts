import { menuSections, type MenuItem } from '../data/menu.ts';
import { $, itemThumb, itemThumbAvif } from '../kiosk/dom.ts';
import { callFn } from '../kiosk/firebase.ts';
import { fetchMenuOverrides, type MenuOverridesMap } from '../kiosk/menu-overrides.ts';
import { snack } from '../kiosk/snackbar.ts';
import { fnError, isAuthCode, logout, staffErrorMessage, type Staff } from './session.ts';
import { esc, go, icon } from './ui.ts';

export type MenuFilterMode = 'all' | 'oos' | 'custom';

export interface CatalogEntry {
  sectionId: string;
  sectionTitle: string;
  item: MenuItem;
}

export const MAX_PESO = 50_000;

/** Parses a peso text field into a validated whole-number price, or null if invalid. */
export function parsePesoInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PESO) return null;
  return n;
}

export function hasPriceOverride(item: MenuItem, overrides: MenuOverridesMap): boolean {
  const ov = overrides[item.id];
  if (!ov) return false;
  if (typeof ov.price === 'number' && ov.price !== item.price) return true;
  if (ov.variantPrices && Object.keys(ov.variantPrices).length > 0) return true;
  return false;
}

export function countOverrideStats(
  entries: readonly CatalogEntry[],
  overrides: MenuOverridesMap,
): { total: number; outOfStock: number; customPrice: number } {
  let outOfStock = 0;
  let customPrice = 0;
  for (const { item } of entries) {
    if (overrides[item.id]?.outOfStock) outOfStock++;
    if (hasPriceOverride(item, overrides)) customPrice++;
  }
  return { total: entries.length, outOfStock, customPrice };
}

export function filterMenuCatalog(
  entries: readonly CatalogEntry[],
  overrides: MenuOverridesMap,
  mode: MenuFilterMode,
  sectionId: string,
  query: string,
): CatalogEntry[] {
  const q = query.trim().toLowerCase();
  return entries.filter(({ sectionId: sid, sectionTitle, item }) => {
    if (sectionId !== 'all' && sid !== sectionId) return false;
    if (mode === 'oos' && !overrides[item.id]?.outOfStock) return false;
    if (mode === 'custom' && !hasPriceOverride(item, overrides)) return false;
    if (q) {
      const hay = `${item.name} ${item.description} ${sectionTitle}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function allCatalogEntries(): CatalogEntry[] {
  const out: CatalogEntry[] = [];
  for (const sec of menuSections) {
    for (const item of sec.items) {
      if (!item.isHeader) out.push({ sectionId: sec.id, sectionTitle: sec.title, item });
    }
  }
  return out;
}

function isPricedVariantItem(item: MenuItem): boolean {
  return Boolean(item.variants?.length && !item.allowMultiSelect);
}

function renderItemCard(item: MenuItem, overrides: MenuOverridesMap, busy: boolean): string {
  const ov = overrides[item.id];
  const isOos = Boolean(ov?.outOfStock);
  const priceEdited = hasPriceOverride(item, overrides);
  const tags: string[] = [];
  if (isOos) tags.push('<span class="smenu-pill smenu-pill--oos">Out of stock</span>');
  if (priceEdited) tags.push('<span class="smenu-pill smenu-pill--price">Custom price</span>');

  let priceRowsHtml = '';
  if (isPricedVariantItem(item)) {
    priceRowsHtml = (item.variants ?? [])
      .map((v) => {
        const current = ov?.variantPrices?.[v.label] ?? v.price;
        const customized = current !== v.price;
        return `<div class="smenu-price-row" data-price-row data-item-id="${esc(item.id)}" data-variant="${esc(v.label)}" data-current="${current}">
          <span class="smenu-price-row__label">${esc(v.label)}${customized ? ` <span class="smenu-price-row__default">(Default ₱${v.price})</span>` : ''}</span>
          <label class="smenu-price-box" aria-label="${esc(item.name)} ${esc(v.label)} price in pesos">
            <span class="smenu-price-box__peso" aria-hidden="true">₱</span>
            <input type="text" inputmode="numeric" pattern="[0-9]*" value="${current}" data-price-input ${busy ? 'disabled' : ''}>
          </label>
          <button type="button" class="smenu-btn" data-save-price disabled>Save</button>
          ${customized ? `<button type="button" class="smenu-btn smenu-btn--ghost" data-reset-price ${busy ? 'disabled' : ''}>Reset</button>` : ''}
        </div>`;
      })
      .join('');
  } else {
    const defPrice = item.price ?? 0;
    const current = ov?.price ?? defPrice;
    const customized = current !== defPrice;
    priceRowsHtml = `<div class="smenu-price-row" data-price-row data-item-id="${esc(item.id)}" data-current="${current}">
      <span class="smenu-price-row__label">Price${customized ? ` <span class="smenu-price-row__default">(Default ₱${defPrice})</span>` : ''}</span>
      <label class="smenu-price-box" aria-label="${esc(item.name)} price in pesos">
        <span class="smenu-price-box__peso" aria-hidden="true">₱</span>
        <input type="text" inputmode="numeric" pattern="[0-9]*" value="${current}" data-price-input ${busy ? 'disabled' : ''}>
      </label>
      <button type="button" class="smenu-btn" data-save-price disabled>Save</button>
      ${customized ? `<button type="button" class="smenu-btn smenu-btn--ghost" data-reset-price ${busy ? 'disabled' : ''}>Reset</button>` : ''}
    </div>`;
  }

  return `<article class="smenu-item${isOos ? ' is-oos' : ''}" data-menu-item="${esc(item.id)}">
    <div class="smenu-item__top">
      <div class="smenu-item__thumb">
        <picture>
          <source srcset="${esc(itemThumbAvif(item.imageUrl))}" type="image/avif">
          <img src="${esc(itemThumb(item.imageUrl))}" alt="" width="48" height="48" loading="lazy" decoding="async">
        </picture>
      </div>
      <div class="smenu-item__info">
        <h3 class="smenu-item__name">${esc(item.name)}</h3>
        ${tags.length ? `<div class="smenu-item__tags">${tags.join('')}</div>` : ''}
      </div>
      <button type="button" class="smenu-toggle" role="switch" aria-checked="${isOos ? 'false' : 'true'}" data-toggle-stock="${esc(item.id)}" ${busy ? 'disabled' : ''}>
        ${icon(isOos ? 'visibility_off_rounded' : 'check_circle_rounded')}
        <span>${busy ? 'Saving...' : isOos ? 'Out of stock' : 'In stock'}</span>
      </button>
    </div>
    <div class="smenu-prices">${priceRowsHtml}</div>
  </article>`;
}

export function mountMenuManager(root: HTMLElement, getStaff: () => Staff | null): () => void {
  const entries = allCatalogEntries();
  const byId = new Map(entries.map((e) => [e.item.id, e.item]));
  let disposed = false;
  let fetchSeq = 0;
  let loading = false;
  let error: string | null = null;
  let mode: MenuFilterMode = 'all';
  let sectionFilter = 'all';
  let searchQuery = '';
  let overrides: MenuOverridesMap = {};
  const busyIds = new Set<string>();

  root.innerHTML = `<div class="smenu">
  <header class="appbar smenu__bar">
    <button type="button" class="icon-btn" data-act="back" aria-label="Back to dashboard">${icon('arrow_back')}</button>
    <h1 class="appbar__title smenu__title">MENU MANAGER</h1>
    <button type="button" class="icon-btn smenu__refresh" data-act="refresh" aria-label="Refresh menu overrides">${icon('refresh_rounded')}</button>
  </header>
  <main class="smenu__main">
    <p class="smenu__intro">Mark items out of stock to hide them from the landing page and kiosk ordering, or adjust any price live.</p>
    <div class="smenu__controls">
      <div class="smenu__tabs" role="tablist" aria-label="Filter menu items" data-menu-tabs></div>
      <div class="smenu__search">
        ${icon('search_rounded')}
        <input type="search" placeholder="Search item name (e.g. Choco Oreo, Couple Snack Combo)..." aria-label="Search menu items" data-menu-search>
        <button type="button" class="smenu__clear" data-search-clear aria-label="Clear search" hidden>${icon('close')}</button>
      </div>
      <div class="smenu__cats" role="tablist" aria-label="Menu sections" data-menu-cats></div>
    </div>
    <div data-menu-banner></div>
    <div data-menu-list></div>
  </main>
</div>`;

  const tabsEl = $<HTMLElement>('[data-menu-tabs]', root);
  const catsEl = $<HTMLElement>('[data-menu-cats]', root);
  const bannerEl = $<HTMLElement>('[data-menu-banner]', root);
  const listEl = $<HTMLElement>('[data-menu-list]', root);
  const searchInput = $<HTMLInputElement>('[data-menu-search]', root);
  const clearBtn = $<HTMLButtonElement>('[data-search-clear]', root);
  const refreshBtn = $<HTMLButtonElement>('[data-act="refresh"]', root);

  function renderControls() {
    const stats = countOverrideStats(entries, overrides);
    const tabs: { id: MenuFilterMode; label: string; count: number }[] = [
      { id: 'all', label: 'All items', count: stats.total },
      { id: 'oos', label: 'Out of stock', count: stats.outOfStock },
      { id: 'custom', label: 'Custom price', count: stats.customPrice },
    ];
    tabsEl.innerHTML = tabs
      .map(
        (t) => `<button type="button" role="tab" aria-selected="${mode === t.id ? 'true' : 'false'}" class="smenu__tab${mode === t.id ? ' is-active' : ''}" data-filter="${t.id}"><span>${t.label}</span><span class="smenu__count">${t.count}</span></button>`,
      )
      .join('');

    const cats = [{ id: 'all', title: 'All sections' }, ...menuSections.map((s) => ({ id: s.id, title: s.title }))];
    catsEl.innerHTML = cats
      .map(
        (c) => `<button type="button" role="tab" aria-selected="${sectionFilter === c.id ? 'true' : 'false'}" class="smenu__cat${sectionFilter === c.id ? ' is-active' : ''}" data-cat="${esc(c.id)}">${esc(c.title)}</button>`,
      )
      .join('');
    refreshBtn.disabled = loading;
  }

  function renderList() {
    bannerEl.innerHTML = error ? `<p class="smenu__banner" role="alert">${esc(error)}</p>` : '';
    const filtered = filterMenuCatalog(entries, overrides, mode, sectionFilter, searchQuery);
    if (!filtered.length) {
      listEl.innerHTML = `<div class="smenu__empty">
        ${icon('menu_book_rounded')}
        <p class="smenu__empty-title">No matching menu items</p>
        <p class="smenu__empty-sub">${mode === 'oos' ? 'Nothing is marked out of stock right now.' : mode === 'custom' ? 'All menu items are using their default prices.' : 'Try a different search term or section.'}</p>
      </div>`;
      return;
    }
    const grouped = new Map<string, { title: string; items: MenuItem[] }>();
    for (const entry of filtered) {
      let group = grouped.get(entry.sectionId);
      if (!group) {
        group = { title: entry.sectionTitle, items: [] };
        grouped.set(entry.sectionId, group);
      }
      group.items.push(entry.item);
    }
    listEl.innerHTML = [...grouped.values()]
      .map(
        (g) => `<section class="smenu__group">
          <h2 class="smenu__sec">${esc(g.title)}</h2>
          <div class="smenu__list">${g.items.map((item) => renderItemCard(item, overrides, busyIds.has(item.id))).join('')}</div>
        </section>`,
      )
      .join('');
  }

  function render() {
    renderControls();
    renderList();
  }

  async function loadOverrides() {
    if (!getStaff()) return;
    const seq = ++fetchSeq;
    loading = true;
    error = null;
    renderControls();
    try {
      const loaded = await fetchMenuOverrides();
      if (disposed || seq !== fetchSeq) return;
      overrides = loaded;
    } catch (e) {
      if (disposed || seq !== fetchSeq) return;
      error = staffErrorMessage(e, 'Could not load menu overrides', 'Could not load live menu settings. Tap refresh to retry.');
    }
    if (disposed || seq !== fetchSeq) return;
    loading = false;
    render();
  }

  async function saveMutation(
    itemId: string,
    payload: Record<string, unknown>,
    successMsg: string,
  ) {
    if (busyIds.has(itemId) || !getStaff()) return;
    busyIds.add(itemId);
    error = null;
    renderList();
    try {
      const res = await callFn<{ success?: boolean; items?: MenuOverridesMap }>('updateMenuOverride', {
        itemId,
        ...payload,
      });
      if (disposed) return;
      if (res.success === true && res.items) {
        overrides = res.items;
        snack(successMsg, { color: '#1E7A3C', seconds: 3 });
      } else {
        error = 'Could not save menu change. Please try again.';
      }
    } catch (e) {
      if (disposed) return;
      const fe = fnError(e);
      if (fe && isAuthCode(fe.code)) {
        void logout();
        snack('Staff session expired. Please sign in again.', { color: '#B3261E', seconds: 4 });
        return;
      }
      error = staffErrorMessage(e, 'Could not save menu change', 'Could not save menu change. Please try again.');
    } finally {
      busyIds.delete(itemId);
      if (!disposed) render();
    }
  }

  function updatePriceRowButton(row: HTMLElement) {
    const input = row.querySelector<HTMLInputElement>('[data-price-input]');
    const btn = row.querySelector<HTMLButtonElement>('[data-save-price]');
    if (!input || !btn) return;
    const parsed = parsePesoInput(input.value);
    const current = Number(row.dataset.current);
    btn.disabled = parsed === null || parsed === current || busyIds.has(row.dataset.itemId ?? '');
  }

  function submitPriceRow(row: HTMLElement) {
    const itemId = row.dataset.itemId ?? '';
    const variant = row.dataset.variant;
    const input = row.querySelector<HTMLInputElement>('[data-price-input]');
    const item = byId.get(itemId);
    if (!item || !input) return;
    const parsed = parsePesoInput(input.value);
    if (parsed === null) {
      error = `Enter a whole peso price between ₱1 and ₱${MAX_PESO}.`;
      renderList();
      return;
    }
    if (parsed === Number(row.dataset.current)) return;
    if (variant) {
      void saveMutation(
        itemId,
        { variantPrices: { [variant]: parsed } },
        `${item.name} (${variant}) updated to ₱${parsed}`,
      );
    } else {
      void saveMutation(itemId, { price: parsed }, `${item.name} updated to ₱${parsed}`);
    }
  }

  const ac = new AbortController();
  const { signal } = ac;

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    clearBtn.hidden = searchQuery.length === 0;
    renderList();
  }, { signal });

  clearBtn.addEventListener('click', () => {
    searchQuery = '';
    searchInput.value = '';
    clearBtn.hidden = true;
    searchInput.focus();
    renderList();
  }, { signal });

  root.addEventListener('input', (ev) => {
    const input = (ev.target as HTMLElement).closest<HTMLInputElement>('[data-price-input]');
    const row = input?.closest<HTMLElement>('[data-price-row]');
    if (row) updatePriceRowButton(row);
  }, { signal });

  root.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    const input = (ev.target as HTMLElement).closest<HTMLInputElement>('[data-price-input]');
    const row = input?.closest<HTMLElement>('[data-price-row]');
    if (row) {
      ev.preventDefault();
      submitPriceRow(row);
    }
  }, { signal });

  root.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement;
    const actBtn = target.closest<HTMLElement>('[data-act]');
    if (actBtn) {
      if (actBtn.dataset.act === 'back') go('/staff/dashboard');
      else if (actBtn.dataset.act === 'refresh') void loadOverrides();
      return;
    }
    const filterBtn = target.closest<HTMLElement>('[data-filter]');
    if (filterBtn) {
      mode = (filterBtn.dataset.filter as MenuFilterMode) ?? 'all';
      render();
      return;
    }
    const catBtn = target.closest<HTMLElement>('[data-cat]');
    if (catBtn) {
      sectionFilter = catBtn.dataset.cat ?? 'all';
      render();
      return;
    }
    const stockBtn = target.closest<HTMLElement>('[data-toggle-stock]');
    if (stockBtn) {
      const itemId = stockBtn.dataset.toggleStock ?? '';
      const item = byId.get(itemId);
      if (!item) return;
      const nextOos = !overrides[itemId]?.outOfStock;
      void saveMutation(
        itemId,
        { outOfStock: nextOos },
        nextOos ? `${item.name} marked out of stock` : `${item.name} back in stock`,
      );
      return;
    }
    const saveBtn = target.closest<HTMLElement>('[data-save-price]');
    if (saveBtn) {
      const row = saveBtn.closest<HTMLElement>('[data-price-row]');
      if (row) submitPriceRow(row);
      return;
    }
    const resetBtn = target.closest<HTMLElement>('[data-reset-price]');
    if (resetBtn) {
      const row = resetBtn.closest<HTMLElement>('[data-price-row]');
      if (!row) return;
      const itemId = row.dataset.itemId ?? '';
      const variant = row.dataset.variant;
      const item = byId.get(itemId);
      if (!item) return;
      if (variant) {
        void saveMutation(itemId, { variantPrices: { [variant]: null } }, `${item.name} (${variant}) reset to default price`);
      } else {
        void saveMutation(itemId, { price: null }, `${item.name} reset to default price`);
      }
    }
  }, { signal });

  render();
  void loadOverrides();
  return () => {
    disposed = true;
    ac.abort();
  };
}
