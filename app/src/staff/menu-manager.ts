import { menuSections, type MenuItem } from '../data/menu.ts';
import { $, itemThumb, itemThumbAvif } from '../kiosk/dom.ts';
import {
  CLIENT_IMAGE_COMPRESS_TARGET_CHARS,
  MAX_MENU_PRICE,
} from '../kiosk/menu-config-contract.ts';
import {
  customItemToMenuItem,
  fetchCustomItemPhotos,
  fetchMenuConfig,
  fetchPublicMenuConfig,
  mergeSlimCustomMenuItems,
  type CustomMenuItem,
  type CustomMenuItemsMap,
  type MenuOverridesMap,
  type SlimCustomMenuItemsMap,
} from '../kiosk/menu-overrides.ts';
import { snack } from '../kiosk/snackbar.ts';
import { peekCache, writeCache } from './cache.ts';
import { classifyStaffError, staffCall } from './call.ts';
import { bindStaffNav, staffNav } from './nav.ts';
import { type Staff } from './session.ts';
import { esc, go, icon } from './ui.ts';

export type MenuFilterMode = 'all' | 'added' | 'oos' | 'custom';

export interface CatalogEntry {
  sectionId: string;
  sectionTitle: string;
  item: MenuItem;
  isCustom?: boolean;
  subGroupId?: string;
}

export const MAX_PESO = MAX_MENU_PRICE;
export const MAX_IMAGE_DATA_URL_CHARS = CLIENT_IMAGE_COMPRESS_TARGET_CHARS;

export const DRINK_SUBGROUP_OPTIONS: readonly { id: string; label: string }[] = [
  { id: 'header_coolers', label: 'Coolers' },
  { id: 'header_lemon', label: 'Lemon Series' },
  { id: 'header_oreo', label: 'Oreo Craze' },
  { id: 'header_milo', label: 'Milo Craze' },
  { id: 'header_cream_float', label: 'Cream Float Craze' },
  { id: 'header_coffee_foam', label: 'Coffee Foam' },
];

const DRINK_SUBGROUP_LABELS = new Map(DRINK_SUBGROUP_OPTIONS.map((o) => [o.id, o.label]));
const SECTION_TITLES = new Map(menuSections.map((s) => [s.id, s.title]));

/**
 * Serializes async tasks onto one promise chain: each task starts only
 * after the previous one settles (success or failure), and callers still
 * receive their own task's result. Used for menu mutations so concurrent
 * full-map responses cannot be applied out of order.
 */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = chain.then(task, task);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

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
  customItems: CustomMenuItemsMap = {},
): { total: number; added: number; outOfStock: number; customPrice: number } {
  let added = 0;
  let outOfStock = 0;
  let customPrice = 0;
  for (const { item, isCustom } of entries) {
    if (isCustom) {
      added++;
      if (customItems[item.id]?.outOfStock) outOfStock++;
    } else {
      if (overrides[item.id]?.outOfStock) outOfStock++;
      if (hasPriceOverride(item, overrides)) customPrice++;
    }
  }
  return { total: entries.length, added, outOfStock, customPrice };
}

export function filterMenuCatalog(
  entries: readonly CatalogEntry[],
  overrides: MenuOverridesMap,
  mode: MenuFilterMode,
  sectionId: string,
  query: string,
  customItems: CustomMenuItemsMap = {},
): CatalogEntry[] {
  const q = query.trim().toLowerCase();
  return entries.filter(({ sectionId: sid, sectionTitle, item, isCustom, subGroupId }) => {
    if (sectionId !== 'all' && sid !== sectionId) return false;
    if (mode === 'added' && !isCustom) return false;
    if (mode === 'oos') {
      const isOos = isCustom ? Boolean(customItems[item.id]?.outOfStock) : Boolean(overrides[item.id]?.outOfStock);
      if (!isOos) return false;
    }
    if (mode === 'custom' && (isCustom || !hasPriceOverride(item, overrides))) return false;
    if (q) {
      const subLabel = subGroupId ? (DRINK_SUBGROUP_LABELS.get(subGroupId) ?? '') : '';
      const hay = `${item.name} ${item.description} ${sectionTitle} ${subLabel}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function buildCatalogEntries(customItems: CustomMenuItemsMap = {}): CatalogEntry[] {
  const out: CatalogEntry[] = [];
  const customBySection = new Map<string, CustomMenuItem[]>();
  const sortedCustom = Object.values(customItems).sort((a, b) =>
    (a.createdAt || '').localeCompare(b.createdAt || '') || a.name.localeCompare(b.name),
  );
  for (const c of sortedCustom) {
    const list = customBySection.get(c.sectionId) ?? [];
    list.push(c);
    customBySection.set(c.sectionId, list);
  }
  for (const sec of menuSections) {
    for (const item of sec.items) {
      if (!item.isHeader) out.push({ sectionId: sec.id, sectionTitle: sec.title, item });
    }
    for (const c of customBySection.get(sec.id) ?? []) {
      out.push({
        sectionId: sec.id,
        sectionTitle: SECTION_TITLES.get(sec.id) ?? sec.title,
        item: customItemToMenuItem(c),
        isCustom: true,
        ...(c.subGroupId ? { subGroupId: c.subGroupId } : {}),
      });
    }
  }
  return out;
}

function isPricedVariantItem(item: MenuItem): boolean {
  return Boolean(item.variants?.length && !item.allowMultiSelect);
}

/** Uploads above this size are rejected before any decode attempt. */
export const MAX_IMAGE_FILE_BYTES = 15 * 1024 * 1024;
/** Decoded images above this many pixels are rejected before drawing. */
export const MAX_IMAGE_PIXELS = 40_000_000;

/**
 * Pre-decode guard for a user-picked photo: type and file size are checked
 * before `URL.createObjectURL`, so a huge gallery photo is rejected
 * instantly instead of being fully decoded on a low-end staff tablet.
 */
export function assertImageFileWithinLimits(file: { type: string; size: number }): void {
  if (!file.type.startsWith('image/')) {
    throw new Error('Please choose a JPG, PNG, or WebP photo.');
  }
  if (file.size > MAX_IMAGE_FILE_BYTES) {
    throw new Error('That photo is too large. Please choose a smaller photo (under 15 MB).');
  }
}

/** Center-crops and compresses an uploaded image file to a square WebP/JPEG data URL under 42 KB. */
async function compressItemImage(file: File): Promise<string> {
  assertImageFileWithinLimits(file);
  // Reject oversized rasters from header metadata before any full decode on
  // a low-end tablet: createImageBitmap reads dimensions without rasterizing.
  // Without the probe API at all, big files get the same rejection — the
  // <img> path's pixel check runs only AFTER full decode.
  if (typeof createImageBitmap !== 'function' && file.size > 2 * 1024 * 1024) {
    throw new Error('Could not read that image file. Please try a smaller photo.');
  }
  if (typeof createImageBitmap === 'function') {
    try {
      const probe = await createImageBitmap(file);
      const pixels = probe.width * probe.height;
      probe.close();
      if (!probe.width || !probe.height) throw new Error('Image dimensions could not be read.');
      if (pixels > MAX_IMAGE_PIXELS) {
        throw new Error('That photo is too large. Please choose a smaller photo.');
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'That photo is too large. Please choose a smaller photo.') throw err;
      // createImageBitmap exists but failed: never fall through to the full
      // <img> decode for a big file — the pixel check there runs only AFTER
      // rasterization, so a 15 MB JPEG can still blow up tablet memory.
      // Small files keep the fallback (probe flakes on tiny/odd files).
      if (file.size > 2 * 1024 * 1024) {
        throw new Error('Could not read that image file. Please try a smaller photo.');
      }
    }
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read that image file.'));
      el.src = objectUrl;
    });
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) throw new Error('Image dimensions could not be read.');
    if (srcW * srcH > MAX_IMAGE_PIXELS) {
      throw new Error('That photo is too large. Please choose a smaller photo.');
    }
    const side = Math.min(srcW, srcH);
    const sx = Math.floor((srcW - side) / 2);
    const sy = Math.floor((srcH - side) / 2);

    const attempts: Array<{ size: number; mime: string; quality: number }> = [
      { size: 360, mime: 'image/webp', quality: 0.78 },
      { size: 360, mime: 'image/webp', quality: 0.64 },
      { size: 320, mime: 'image/webp', quality: 0.52 },
      { size: 280, mime: 'image/webp', quality: 0.44 },
      { size: 320, mime: 'image/jpeg', quality: 0.72 },
      { size: 280, mime: 'image/jpeg', quality: 0.58 },
      { size: 240, mime: 'image/jpeg', quality: 0.48 },
    ];

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Image compression is not available in this browser.');

    for (const { size, mime, quality } of attempts) {
      canvas.width = size;
      canvas.height = size;
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
      const dataUrl = canvas.toDataURL(mime, quality);
      if (
        /^data:image\/(webp|jpeg|png);base64,/.test(dataUrl) &&
        dataUrl.length <= MAX_IMAGE_DATA_URL_CHARS
      ) {
        return dataUrl;
      }
    }
    throw new Error('That photo is too detailed to compress cleanly. Try a simpler photo.');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Key for an unsaved price edit: one per price row (item + optional variant). */
function dirtyPriceKey(itemId: string, variant?: string): string {
  return variant ? `${itemId}|${variant}` : itemId;
}

function renderItemCard(
  entry: CatalogEntry,
  overrides: MenuOverridesMap,
  customItems: CustomMenuItemsMap,
  busy: boolean,
  confirmingDelete: boolean,
  dirtyPrices?: ReadonlyMap<string, string>,
): string {
  const { item, isCustom, subGroupId } = entry;
  const ov = isCustom ? undefined : overrides[item.id];
  const customObj = isCustom ? customItems[item.id] : undefined;
  const isOos = isCustom ? Boolean(customObj?.outOfStock) : Boolean(ov?.outOfStock);
  const priceEdited = !isCustom && hasPriceOverride(item, overrides);
  const tags: string[] = [];
  if (isCustom) tags.push('<span class="smenu-pill smenu-pill--added">Custom</span>');
  if (isCustom && subGroupId) {
    const subLabel = DRINK_SUBGROUP_LABELS.get(subGroupId);
    if (subLabel) tags.push(`<span class="smenu-pill smenu-pill--sub">${esc(subLabel)}</span>`);
  }
  if (isOos) tags.push('<span class="smenu-pill smenu-pill--oos">Out of stock</span>');
  if (priceEdited) tags.push('<span class="smenu-pill smenu-pill--price">Custom price</span>');

  let priceRowsHtml = '';
  if (isPricedVariantItem(item)) {
    priceRowsHtml = (item.variants ?? [])
      .map((v) => {
        const current = ov?.variantPrices?.[v.label] ?? v.price;
        const customized = current !== v.price;
        // An unsaved typed value survives re-renders triggered by other items.
        const dirty = dirtyPrices?.get(dirtyPriceKey(item.id, v.label));
        const parsedDirty = dirty === undefined ? null : parsePesoInput(dirty);
        const saveDisabled = busy || parsedDirty === null || parsedDirty === current;
        return `<div class="smenu-price-row" data-price-row data-item-id="${esc(item.id)}" data-variant="${esc(v.label)}" data-current="${current}">
          <span class="smenu-price-row__label">${esc(v.label)}${customized ? ` <span class="smenu-price-row__default">(Default ₱${v.price})</span>` : ''}</span>
          <label class="smenu-price-box" aria-label="${esc(item.name)} ${esc(v.label)} price in pesos">
            <span class="smenu-price-box__peso" aria-hidden="true">₱</span>
            <input type="text" inputmode="numeric" pattern="[0-9]*" value="${esc(dirty ?? String(current))}" data-price-input ${busy ? 'disabled' : ''}>
          </label>
          <button type="button" class="smenu-btn" data-save-price ${saveDisabled ? 'disabled' : ''}>Save</button>
          ${customized ? `<button type="button" class="smenu-btn smenu-btn--ghost" data-reset-price ${busy ? 'disabled' : ''}>Reset</button>` : ''}
        </div>`;
      })
      .join('');
  } else {
    const defPrice = item.price ?? 0;
    const current = ov?.price ?? defPrice;
    const customized = current !== defPrice;
    const dirty = dirtyPrices?.get(dirtyPriceKey(item.id));
    const parsedDirty = dirty === undefined ? null : parsePesoInput(dirty);
    const saveDisabled = busy || parsedDirty === null || parsedDirty === current;
    priceRowsHtml = `<div class="smenu-price-row" data-price-row data-item-id="${esc(item.id)}" data-current="${current}">
      <span class="smenu-price-row__label">Price${customized ? ` <span class="smenu-price-row__default">(Default ₱${defPrice})</span>` : ''}</span>
      <label class="smenu-price-box" aria-label="${esc(item.name)} price in pesos">
        <span class="smenu-price-box__peso" aria-hidden="true">₱</span>
        <input type="text" inputmode="numeric" pattern="[0-9]*" value="${esc(dirty ?? String(current))}" data-price-input ${busy ? 'disabled' : ''}>
      </label>
      <button type="button" class="smenu-btn" data-save-price ${saveDisabled ? 'disabled' : ''}>Save</button>
      ${customized ? `<button type="button" class="smenu-btn smenu-btn--ghost" data-reset-price ${busy ? 'disabled' : ''}>Reset</button>` : ''}
    </div>`;
  }

  const avif = itemThumbAvif(item.imageUrl);
  const customActionsHtml = isCustom
    ? `<div class="smenu-item__custom-actions">
        <button type="button" class="smenu-btn smenu-btn--ghost" data-edit-custom="${esc(item.id)}" ${busy ? 'disabled' : ''}>Edit details</button>
        <button type="button" class="smenu-btn smenu-btn--danger${confirmingDelete ? ' is-confirm' : ''}" data-delete-custom="${esc(item.id)}" ${busy ? 'disabled' : ''}>
          ${icon('delete_outline_rounded')}
          <span>${confirmingDelete ? 'Confirm delete' : 'Delete'}</span>
        </button>
      </div>`
    : '';

  return `<article class="smenu-item${isOos ? ' is-oos' : ''}" data-menu-item="${esc(item.id)}">
    <div class="smenu-item__top">
      <div class="smenu-item__thumb">
        <picture>
          ${avif ? `<source srcset="${esc(avif)}" type="image/avif">` : ''}
          <img src="${esc(itemThumb(item.imageUrl))}" alt="" width="48" height="48" loading="lazy" decoding="async">
        </picture>
      </div>
      <div class="smenu-item__info">
        <h3 class="smenu-item__name">${esc(item.name)}</h3>
        ${isCustom && item.description ? `<p class="smenu-item__desc">${esc(item.description)}</p>` : ''}
        ${tags.length ? `<div class="smenu-item__tags">${tags.join('')}</div>` : ''}
      </div>
      <button type="button" class="smenu-toggle" role="switch" aria-checked="${isOos ? 'false' : 'true'}" data-toggle-stock="${esc(item.id)}" ${busy ? 'disabled' : ''}>
        ${icon(isOos ? 'visibility_off_rounded' : 'check_circle_rounded')}
        <span>${busy ? 'Saving...' : isOos ? 'Out of stock' : 'In stock'}</span>
      </button>
    </div>
    <div class="smenu-prices">${priceRowsHtml}</div>
    ${customActionsHtml}
  </article>`;
}

export function mountMenuManager(root: HTMLElement, getStaff: () => Staff | null): () => void {
  let disposed = false;
  let fetchSeq = 0;
  // Counts loads only (mutations bump fetchSeq but are not loads), so a load
  // gone stale via a mutation can tell it is still the latest load and must
  // clear its own loading/refreshing flags instead of stranding them.
  let loadSeq = 0;
  let loading = false;
  let error: string | null = null;
  let mode: MenuFilterMode = 'all';
  let sectionFilter = 'all';
  let searchQuery = '';
  let hasCachedMenu = false;
  let refreshing = false;
  let overrides: MenuOverridesMap = {};
  let customItems: CustomMenuItemsMap = {};
  let entries: CatalogEntry[] = buildCatalogEntries();
  let byId = new Map(entries.map((e) => [e.item.id, e]));
  const busyIds = new Set<string>();
  /** Every menu mutation (price/stock save, custom save, delete) runs one at
   *  a time through this queue. Each callable returns the full server map,
   *  so two concurrent mutations for different items could otherwise land
   *  out of order and the older payload would revert the newer one in the UI. */
  const enqueueMutation = createSerialQueue();
  /** Unsaved typed price values keyed by dirtyPriceKey; re-renders re-apply them. */
  const dirtyPrices = new Map<string, string>();
  /** Last card HTML written per item id, so a re-render only replaces cards
   *  whose markup actually changed instead of re-parsing the whole catalog. */
  const lastCardHtml = new Map<string, string>();
  /** Focus target remembered across a render where the control was disabled
   *  (e.g. a busy toggle), so it can be restored once the control re-enables. */
  let pendingFocusRestore: {
    itemId: string;
    variant: string;
    button: 'save' | 'reset' | 'toggle' | 'edit' | 'delete' | null;
    sel: number | null;
  } | null = null;
  let confirmDeleteId: string | null = null;

  // Add / Edit item form state.
  let formOpen = false;
  let formSaving = false;
  /** Bumped on every open/close so an in-flight save cannot clobber a newer form. */
  let formGeneration = 0;
  /** Bumped on every photo pick/clear and form open/close so a slower earlier
   *  compression cannot overwrite the current photo (or attach to a newer form). */
  let photoGeneration = 0;
  let formError: string | null = null;
  let editingId: string | null = null;
  let formName = '';
  let formPrice = '';
  let formSectionId = 'drinks';
  let formSubGroupId = 'header_coolers';
  let formDescription = '';
  let formImageDataUrl = '';
  /** Editing an item whose server photo bytes are unknown locally (slim merge
   *  kept `hasImage`): save must omit the photo key, not send null (deletion),
   *  until the user explicitly picks a new photo or clears this one. */
  let formImageUnknownServerPhoto = false;

  function rebuildCatalog() {
    entries = buildCatalogEntries(customItems);
    byId = new Map(entries.map((e) => [e.item.id, e]));
  }

  root.innerHTML = `<div class="staff-shell">${staffNav('menu', getStaff())}<div class="smenu">
  <header class="appbar smenu__bar">
    <button type="button" class="icon-btn" data-act="back" aria-label="Back to dashboard">${icon('arrow_back')}</button>
    <h1 class="appbar__title smenu__title">MENU MANAGER</h1>
    <button type="button" class="icon-btn smenu__refresh" data-act="refresh" aria-label="Refresh menu overrides">${icon('refresh_rounded')}</button>
  </header>
  <main class="smenu__main">
    <div class="smenu__head-row">
      <p class="smenu__intro">Add new dishes or drinks, mark items out of stock, or adjust prices live across the landing page and kiosk.</p>
      <button type="button" class="smenu__add-btn" data-act="open-add">${icon('add_rounded')}<span>Add item</span></button>
    </div>
    <div data-menu-editor></div>
    <div class="smenu__controls">
      <div class="smenu__tabs" role="group" aria-label="Filter menu items" data-menu-tabs></div>
      <div class="smenu__search">
        ${icon('search_rounded')}
        <input type="search" placeholder="Search item name (e.g. Choco Oreo, Couple Snack Combo)..." aria-label="Search menu items" data-menu-search>
        <button type="button" class="smenu__clear" data-search-clear aria-label="Clear search" hidden>${icon('close')}</button>
      </div>
      <div class="smenu__cats" role="group" aria-label="Menu sections" data-menu-cats></div>
    </div>
    <div data-menu-banner></div>
    <div data-menu-list></div>
  </main>
</div></div>`;
  const unbindNav = bindStaffNav(root, getStaff);

  const editorEl = $<HTMLElement>('[data-menu-editor]', root);
  const tabsEl = $<HTMLElement>('[data-menu-tabs]', root);
  const catsEl = $<HTMLElement>('[data-menu-cats]', root);
  const bannerEl = $<HTMLElement>('[data-menu-banner]', root);
  const listEl = $<HTMLElement>('[data-menu-list]', root);
  const searchInput = $<HTMLInputElement>('[data-menu-search]', root);
  const clearBtn = $<HTMLButtonElement>('[data-search-clear]', root);
  const refreshBtn = $<HTMLButtonElement>('[data-act="refresh"]', root);

  function openAddForm() {
    formGeneration += 1;
    photoGeneration += 1;
    editingId = null;
    formName = '';
    formPrice = '';
    formSectionId = sectionFilter !== 'all' ? sectionFilter : 'drinks';
    formSubGroupId = 'header_coolers';
    formDescription = '';
    formImageDataUrl = '';
    formImageUnknownServerPhoto = false;
    formError = null;
    formOpen = true;
    renderEditor();
    editorEl.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    editorEl.querySelector<HTMLInputElement>('[data-field="name"]')?.focus();
  }

  function openEditForm(item: CustomMenuItem) {
    formGeneration += 1;
    photoGeneration += 1;
    editingId = item.id;
    formName = item.name;
    formPrice = String(item.price);
    formSectionId = item.sectionId;
    formSubGroupId = item.subGroupId || 'header_coolers';
    formDescription = item.description || '';
    formImageDataUrl = item.imageDataUrl || '';
    formImageUnknownServerPhoto = !item.imageDataUrl && item.hasImage === true;
    formError = null;
    formOpen = true;
    renderEditor();
    editorEl.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    editorEl.querySelector<HTMLInputElement>('[data-field="name"]')?.focus();
  }

  function closeForm() {
    formGeneration += 1;
    photoGeneration += 1;
    formOpen = false;
    formError = null;
    editingId = null;
    renderEditor();
  }

  function renderEditor() {
    if (!formOpen) {
      editorEl.innerHTML = '';
      return;
    }
    const isDrinks = formSectionId === 'drinks';
    const previewSrc = formImageDataUrl || '/kiosk/images/luna_logo.webp';
    const hasPhotoState = Boolean(formImageDataUrl || formImageUnknownServerPhoto);
    editorEl.innerHTML = `<section class="smenu-form" aria-labelledby="smenu-form-title">
      <div class="smenu-form__head">
        <h2 class="smenu-form__title" id="smenu-form-title">${editingId ? 'Edit custom item' : 'Add new menu item'}</h2>
        <button type="button" class="smenu-form__close" data-act="close-form" aria-label="Close form" ${formSaving ? 'disabled' : ''}>${icon('close')}</button>
      </div>
      ${formError ? `<p class="smenu__banner" role="alert">${esc(formError)}</p>` : ''}
      <form class="smenu-form__body" data-custom-form novalidate>
        <div class="smenu-form__photo-row">
          <div class="smenu-form__preview">
            <img src="${esc(previewSrc)}" alt="Item photo preview" width="84" height="84">
          </div>
          <div class="smenu-form__photo-controls">
            <label class="smenu-btn smenu-btn--ghost smenu-form__upload">
              <span>${hasPhotoState ? 'Change photo' : 'Upload photo'}</span>
              <input type="file" accept="image/*" data-field="photo" ${formSaving ? 'disabled' : ''}>
            </label>
            ${hasPhotoState ? `<button type="button" class="smenu-btn smenu-btn--ghost" data-act="clear-photo" ${formSaving ? 'disabled' : ''}>Remove</button>` : ''}
            <p class="smenu-form__hint">Square crop &amp; compression happen automatically. Optional — defaults to the Luna logo.</p>
          </div>
        </div>
        <div class="smenu-form__grid">
          <label class="smenu-field">
            <span class="smenu-field__label">Item name</span>
            <input type="text" maxlength="80" placeholder="e.g. Iced Matcha Cooler" value="${esc(formName)}" data-field="name" required ${formSaving ? 'disabled' : ''}>
          </label>
          <label class="smenu-field">
            <span class="smenu-field__label">Price (₱)</span>
            <input type="text" inputmode="numeric" pattern="[0-9]*" placeholder="e.g. 59" value="${esc(formPrice)}" data-field="price" required ${formSaving ? 'disabled' : ''}>
          </label>
          <label class="smenu-field">
            <span class="smenu-field__label">Category</span>
            <select data-field="sectionId" ${formSaving ? 'disabled' : ''}>
              ${menuSections.map((s) => `<option value="${esc(s.id)}"${s.id === formSectionId ? ' selected' : ''}>${esc(s.title)}</option>`).join('')}
            </select>
          </label>
          <label class="smenu-field" data-subgroup-wrap ${isDrinks ? '' : 'hidden'}>
            <span class="smenu-field__label">Refreshment group</span>
            <select data-field="subGroupId" ${formSaving ? 'disabled' : ''}>
              ${DRINK_SUBGROUP_OPTIONS.map((o) => `<option value="${esc(o.id)}"${o.id === formSubGroupId ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}
            </select>
          </label>
          <label class="smenu-field smenu-field--full">
            <span class="smenu-field__label">Short description (optional)</span>
            <input type="text" maxlength="160" placeholder="e.g. Sweet matcha cooler served over crushed ice" value="${esc(formDescription)}" data-field="description" ${formSaving ? 'disabled' : ''}>
          </label>
        </div>
        <div class="smenu-form__foot">
          <button type="button" class="smenu-btn smenu-btn--ghost" data-act="close-form" ${formSaving ? 'disabled' : ''}>Cancel</button>
          <button type="submit" class="smenu-btn" ${formSaving ? 'disabled' : ''}>${formSaving ? 'Saving...' : editingId ? 'Save changes' : 'Add to menu'}</button>
        </div>
      </form>
    </section>`;
  }

  function renderControls() {
    // Targeted updates after first mount: counts/pressed state patch in place
    // instead of rebuilding the tab/cat DOM on every render.
    if (tabsEl.querySelector('[data-filter]')) {
      const stats = countOverrideStats(entries, overrides, customItems);
      const counts = { all: stats.total, added: stats.added, oos: stats.outOfStock, custom: stats.customPrice } as const;
      for (const btn of tabsEl.querySelectorAll<HTMLButtonElement>('[data-filter]')) {
        const id = btn.dataset.filter as MenuFilterMode;
        const count = counts[id];
        if (count === undefined) continue;
        const countEl = btn.querySelector<HTMLElement>('.smenu__count');
        if (countEl && countEl.textContent !== String(count)) countEl.textContent = String(count);
        const active = mode === id;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.classList.toggle('is-active', active);
      }
      for (const btn of catsEl.querySelectorAll<HTMLButtonElement>('[data-cat]')) {
        const active = sectionFilter === btn.dataset.cat;
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.classList.toggle('is-active', active);
      }
      refreshBtn.disabled = loading || refreshing;
      return;
    }
    const stats = countOverrideStats(entries, overrides, customItems);
    const tabs: { id: MenuFilterMode; label: string; count: number }[] = [
      { id: 'all', label: 'All items', count: stats.total },
      { id: 'added', label: 'Added', count: stats.added },
      { id: 'oos', label: 'Out of stock', count: stats.outOfStock },
      { id: 'custom', label: 'Custom price', count: stats.customPrice },
    ];
    tabsEl.innerHTML = tabs
      .map(
        (t) => `<button type="button" aria-pressed="${mode === t.id ? 'true' : 'false'}" class="smenu__tab${mode === t.id ? ' is-active' : ''}" data-filter="${t.id}"><span>${t.label}</span><span class="smenu__count">${t.count}</span></button>`,
      )
      .join('');

    const cats = [{ id: 'all', title: 'All sections' }, ...menuSections.map((s) => ({ id: s.id, title: s.title }))];
    catsEl.innerHTML = cats
      .map(
        (c) => `<button type="button" aria-pressed="${sectionFilter === c.id ? 'true' : 'false'}" class="smenu__cat${sectionFilter === c.id ? ' is-active' : ''}" data-cat="${esc(c.id)}">${esc(c.title)}</button>`,
      )
      .join('');
    refreshBtn.disabled = loading || refreshing;
  }

  function groupedSections(list: CatalogEntry[]): { title: string; sectionId: string; entries: CatalogEntry[] }[] {
    const grouped = new Map<string, { title: string; sectionId: string; entries: CatalogEntry[] }>();
    for (const entry of list) {
      let group = grouped.get(entry.sectionId);
      if (!group) {
        group = { title: entry.sectionTitle, sectionId: entry.sectionId, entries: [] };
        grouped.set(entry.sectionId, group);
      }
      group.entries.push(entry);
    }
    return [...grouped.values()];
  }

  function cardHtml(entry: CatalogEntry): string {
    return renderItemCard(entry, overrides, customItems, busyIds.has(entry.item.id), confirmDeleteId === entry.item.id, dirtyPrices);
  }

  function groupHtml(group: { title: string; sectionId: string; entries: CatalogEntry[] }): string {
    return `<section class="smenu__group" data-section="${esc(group.sectionId)}">
      <h2 class="smenu__sec">${esc(group.title)}</h2>
      <div class="smenu__list">${group.entries.map((entry) => cardHtml(entry)).join('')}</div>
    </section>`;
  }

  function emptyHtml(): string {
    return `<div class="smenu__empty">
        ${icon('menu_book_rounded')}
        <p class="smenu__empty-title">No matching menu items</p>
        <p class="smenu__empty-sub">${mode === 'added' ? 'No custom items added yet. Tap Add item above to create one.' : mode === 'oos' ? 'Nothing is marked out of stock right now.' : mode === 'custom' ? 'All built-in menu items are using their default prices.' : 'Try a different search term or section.'}</p>
      </div>`;
  }

  function recordCardHtml(scope: ParentNode): void {
    for (const el of scope.querySelectorAll<HTMLElement>('[data-menu-item]')) {
      const id = el.dataset.menuItem ?? '';
      const entry = id ? byId.get(id) : undefined;
      if (entry) lastCardHtml.set(id, cardHtml(entry));
    }
  }

  function mountListFull(filtered: CatalogEntry[]) {
    lastCardHtml.clear();
    if (!filtered.length) {
      listEl.innerHTML = emptyHtml();
      return;
    }
    listEl.innerHTML = groupedSections(filtered).map((g) => groupHtml(g)).join('');
    recordCardHtml(listEl);
  }

  /** Keyed diff for one group: keeps unchanged cards mounted, replaces only
   *  changed ones, and removes/adds/reorders as the filter changes. */
  function patchGroupCards(list: HTMLElement, entries: CatalogEntry[]): void {
    const ids = entries.map((e) => e.item.id);
    // Duplicate ids cannot be keyed; fall back to a full rebuild.
    if (new Set(ids).size !== ids.length) {
      list.innerHTML = entries.map((entry) => cardHtml(entry)).join('');
      recordCardHtml(list);
      return;
    }
    const existing = new Map<string, HTMLElement>();
    for (const el of list.querySelectorAll<HTMLElement>(':scope > [data-menu-item]')) {
      const id = el.dataset.menuItem ?? '';
      if (id) existing.set(id, el);
    }
    const wanted = new Set(ids);
    for (const [id, el] of existing) {
      if (!wanted.has(id)) {
        el.remove();
        existing.delete(id);
        lastCardHtml.delete(id);
      }
    }
    const template = document.createElement('template');
    let fallback = false;
    for (const entry of entries) {
      const id = entry.item.id;
      const html = cardHtml(entry);
      let el = existing.get(id);
      if (!el || lastCardHtml.get(id) !== html) {
        template.innerHTML = html;
        const fresh = template.content.firstElementChild as HTMLElement | null;
        if (!fresh) {
          fallback = true;
          break;
        }
        if (el) el.replaceWith(fresh);
        else list.appendChild(fresh);
        existing.set(id, fresh);
        el = fresh;
      }
      lastCardHtml.set(id, html);
    }
    if (fallback) {
      list.innerHTML = entries.map((entry) => cardHtml(entry)).join('');
      recordCardHtml(list);
      return;
    }
    for (let i = 0; i < entries.length; i += 1) {
      const el = existing.get(entries[i]!.item.id);
      if (!el) continue;
      const current = list.children[i];
      if (current !== el) list.insertBefore(el, current ?? null);
    }
  }

  function sectionGroupEl(sectionId: string): HTMLElement | null {
    // dataset lookup (no CSS.escape dependency; section ids are slugs anyway).
    return [...listEl.querySelectorAll<HTMLElement>('[data-section]')].find((el) => el.dataset.section === sectionId) ?? null;
  }

  /** Updates one card in place; returns false when the card/section is not mounted. */
  function updateCardInPlace(itemId: string, cardsById?: Map<string, HTMLElement>, html?: string): boolean {
    const entry = byId.get(itemId);
    if (!entry) return false;
    // A caller refreshing every visible card passes one Map built for the
    // whole pass; scanning the full list per card made renderList O(n²).
    const card = cardsById
      ? (cardsById.get(itemId) ?? null)
      : ([...listEl.querySelectorAll<HTMLElement>('[data-menu-item]')].find((el) => el.dataset.menuItem === itemId) ?? null);
    if (!card) return false;
    const nextHtml = html ?? cardHtml(entry);
    const template = document.createElement('template');
    template.innerHTML = nextHtml;
    const fresh = template.content.firstElementChild as HTMLElement | null;
    if (!fresh) return false;
    card.replaceWith(fresh);
    cardsById?.set(itemId, fresh);
    lastCardHtml.set(itemId, nextHtml);
    return true;
  }

  function renderList() {
    bannerEl.innerHTML = error ? `<p class="smenu__banner" role="alert">${esc(error)}</p>` : '';
    // Snapshot focus so a card swap can restore it instead of dropping to
    // <body>: the price input (with caret) and Save/Reset/stock-toggle
    // buttons alike (audit F7 — buttons were lost on every keyboard save).
    const doc = listEl.ownerDocument;
    const active = doc.activeElement as HTMLElement | null;
    let focusItemId: string | null = null;
    let focusVariant = '';
    let focusSel: number | null = null;
    let focusButton: 'save' | 'reset' | 'toggle' | 'edit' | 'delete' | null = null;
    if (active && listEl.contains(active) && active.matches?.('[data-price-input]')) {
      const row = active.closest<HTMLElement>('[data-price-row]');
      if (row) {
        focusItemId = row.dataset.itemId ?? null;
        focusVariant = row.dataset.variant ?? '';
        focusSel = active instanceof HTMLInputElement ? active.selectionStart : null;
      }
    } else if (active && listEl.contains(active) && active.matches?.('[data-save-price],[data-reset-price],[data-toggle-stock],[data-edit-custom],[data-delete-custom]')) {
      const row = active.closest<HTMLElement>('[data-price-row]');
      if (active.matches('[data-save-price]')) focusButton = 'save';
      else if (active.matches('[data-reset-price]')) focusButton = 'reset';
      else if (active.matches('[data-toggle-stock]')) focusButton = 'toggle';
      else if (active.matches('[data-edit-custom]')) focusButton = 'edit';
      else focusButton = 'delete';
      focusItemId = (active as HTMLElement).dataset.toggleStock
        ?? (active as HTMLElement).dataset.editCustom
        ?? (active as HTMLElement).dataset.deleteCustom
        ?? row?.dataset.itemId
        ?? null;
      focusVariant = row?.dataset.variant ?? '';
    }
    if (focusItemId) {
      pendingFocusRestore = null;
    } else if (pendingFocusRestore && (!active || active === doc.body)) {
      // The previous render disabled the focused control (busy state) and
      // dropped focus to <body>; retry the restore now that it may be enabled.
      focusItemId = pendingFocusRestore.itemId;
      focusVariant = pendingFocusRestore.variant;
      focusSel = pendingFocusRestore.sel;
      focusButton = pendingFocusRestore.button;
    } else {
      pendingFocusRestore = null;
    }
    const filtered = filterMenuCatalog(entries, overrides, mode, sectionFilter, searchQuery, customItems);
    if (!filtered.length) {
      pendingFocusRestore = null;
      lastCardHtml.clear();
      listEl.innerHTML = emptyHtml();
      return;
    }
    const groups = groupedSections(filtered);
    const mounted = listEl.querySelectorAll<HTMLElement>('[data-menu-item]').length > 0;
    if (!mounted) {
      mountListFull(filtered);
    } else {
      // Targeted update: refresh each visible card in place and reconcile
      // group order/visibility, instead of re-serializing the whole catalog.
      // A fallback full rebuild (a wanted section/group not mounted) skips
      // the removal/re-append reconcile — `wanted` would be partial and the
      // removal loop would delete freshly rebuilt groups.
      let rebuilt = false;
      const wanted = new Set<string>();
      for (const g of groups) {
        const groupEl = sectionGroupEl(g.sectionId);
        if (!groupEl) {
          lastCardHtml.clear();
          listEl.innerHTML = groupedSections(filtered).map((x) => groupHtml(x)).join('');
          recordCardHtml(listEl);
          rebuilt = true;
          break;
        }
        wanted.add(g.sectionId);
        const list = groupEl.querySelector<HTMLElement>(':scope > .smenu__list');
        if (!list) {
          lastCardHtml.clear();
          listEl.innerHTML = groupedSections(filtered).map((x) => groupHtml(x)).join('');
          recordCardHtml(listEl);
          rebuilt = true;
          break;
        }
        const presentIds = [...list.querySelectorAll<HTMLElement>('[data-menu-item]')].map((c) => c.dataset.menuItem ?? '');
        const wantedIds = g.entries.map((e) => e.item.id);
        // Ordered compare: a reorder-only change (custom-item rename resort)
        // must restage the group's cards, not leave stale DOM order.
        const sameCards = presentIds.length === wantedIds.length && presentIds.every((id, i) => id === wantedIds[i]);
        if (!sameCards) {
          patchGroupCards(list, g.entries);
        } else {
          // One index for this group's cards instead of a full-list scan per
          // card (the old updateCardInPlace loop made renderList O(n²)).
          const cardsById = new Map<string, HTMLElement>();
          for (const c of list.querySelectorAll<HTMLElement>('[data-menu-item]')) {
            const id = c.dataset.menuItem ?? '';
            if (id && !cardsById.has(id)) cardsById.set(id, c);
          }
          for (const entry of g.entries) {
            const html = cardHtml(entry);
            if (lastCardHtml.get(entry.item.id) === html) continue;
            updateCardInPlace(entry.item.id, cardsById, html);
          }
        }
      }
      if (!rebuilt) {
        // Remove groups that fell out of the filter; hide the rest per section.
        for (const el of [...listEl.querySelectorAll<HTMLElement>('[data-section]')]) {
          const sid = el.dataset.section ?? '';
          if (!wanted.has(sid)) {
            for (const card of el.querySelectorAll<HTMLElement>('[data-menu-item]')) {
              const id = card.dataset.menuItem ?? '';
              if (id) lastCardHtml.delete(id);
            }
            el.remove();
          } else el.hidden = sectionFilter !== 'all' && sectionFilter !== sid;
        }
        // Re-append in filter order (moves are cheap; cards themselves stay).
        for (const g of groups) {
          const el = sectionGroupEl(g.sectionId);
          if (el) listEl.appendChild(el);
        }
      }
    }
    if (focusItemId) {
      const row = [...listEl.querySelectorAll<HTMLElement>('[data-price-row]')].find(
        (r) => r.dataset.itemId === focusItemId && (r.dataset.variant ?? '') === focusVariant,
      );
      if (focusButton) {
        const sel = focusButton === 'save' ? '[data-save-price]'
          : focusButton === 'reset' ? '[data-reset-price]'
          : focusButton === 'toggle' ? '[data-toggle-stock]'
          : focusButton === 'edit' ? '[data-edit-custom]'
          : '[data-delete-custom]';
        // Dataset comparison, not selector interpolation: an item id with a
        // quote or bracket would throw SyntaxError in querySelector (D5).
        const btn = (focusButton === 'toggle'
          ? [...listEl.querySelectorAll<HTMLButtonElement>('[data-toggle-stock]')].find((el) => el.dataset.toggleStock === focusItemId) ?? null
          : focusButton === 'edit'
            ? [...listEl.querySelectorAll<HTMLButtonElement>('[data-edit-custom]')].find((el) => el.dataset.editCustom === focusItemId) ?? null
            : focusButton === 'delete'
              ? [...listEl.querySelectorAll<HTMLButtonElement>('[data-delete-custom]')].find((el) => el.dataset.deleteCustom === focusItemId) ?? null
              : row?.querySelector<HTMLButtonElement>(sel)) ?? null;
        if (btn && !btn.disabled) btn.focus();
        if (!btn) pendingFocusRestore = null;
        else if (btn.disabled) pendingFocusRestore = { itemId: focusItemId, variant: focusVariant, button: focusButton, sel: focusSel };
        else pendingFocusRestore = null;
      }
      const input = row?.querySelector<HTMLInputElement>('[data-price-input]');
      if (!focusButton && input && !input.disabled) {
        input.focus();
        pendingFocusRestore = null;
        if (focusSel !== null) {
          try { input.setSelectionRange(focusSel, focusSel); } catch { /* caret restore is best-effort */ }
        }
      } else if (!focusButton) {
        pendingFocusRestore = input ? { itemId: focusItemId, variant: focusVariant, button: null, sel: focusSel } : null;
      }
    }
  }

  function render() {
    renderControls();
    renderList();
  }

  async function loadOverrides() {
    if (!getStaff()) return;
    const seq = ++fetchSeq;
    const myLoad = ++loadSeq;
    // A mutation bumps fetchSeq to invalidate this load's payload; if no newer
    // load superseded us, we still own the flags and must release them.
    const finishStaleLoad = () => {
      if (disposed || myLoad !== loadSeq) return;
      loading = false;
      refreshing = false;
      render();
    };
    if (!hasCachedMenu) loading = true;
    refreshing = true;
    error = null;
    renderControls();
    try {
      // Slim-first (mirrors menu.astro fetchLiveConfig): prices/stock come
      // from the small public doc; the full ~900 KB doc with base64 photos
      // is fetched only when a custom item has a photo this device lacks.
      const slim = await fetchPublicMenuConfig(fetch, { throwOnError: true, bypassCache: true });
      if (disposed || seq !== fetchSeq) return finishStaleLoad();
      overrides = slim.items;
      // Preserve locally cached photo bytes (peekCache seed / prior loads):
      // the full doc is only needed for photos this device still lacks.
      customItems = mergeSlimCustomMenuItems(customItems, slim.customItems);
      if (Object.values(customItems).some((c) => c.hasImage && !c.imageDataUrl)) {
        try {
          // M4: masked read first (only the photos this device lacks); the
          // full ~900 KB doc is the fallback only when the mask yields
          // nothing for ids the slim doc says have photos.
          const missingIds = Object.entries(customItems)
            .filter(([, c]) => c.hasImage && !c.imageDataUrl)
            .map(([id]) => id);
          const masked = await fetchCustomItemPhotos(fetch, missingIds);
          if (disposed || seq !== fetchSeq) return finishStaleLoad();
          const withPhotos: CustomMenuItemsMap = {};
          if (missingIds.every((id) => masked[id])) {
            for (const [id, slimItem] of Object.entries(customItems)) {
              const photo = masked[id];
              withPhotos[id] = photo ? { ...slimItem, imageDataUrl: photo } : slimItem;
            }
          } else {
            const full = await fetchMenuConfig(fetch, undefined, { throwOnError: true, bypassCache: true });
            if (disposed || seq !== fetchSeq) return finishStaleLoad();
            for (const [id, slimItem] of Object.entries(customItems)) {
              const photo = full.customItems[id]?.imageDataUrl ?? masked[id];
              withPhotos[id] = photo ? { ...slimItem, imageDataUrl: photo } : slimItem;
            }
          }
          customItems = withPhotos;
        } catch {
          // Photo bytes are best-effort: prices/stock already loaded from slim.
        }
      }
      rebuildCatalog();
      writeCache('menu-config', { items: overrides, customItems });
      hasCachedMenu = true;
    } catch (e) {
      if (disposed || seq !== fetchSeq) return finishStaleLoad();
      error = classifyStaffError(e, {
        prefix: 'Could not load menu overrides',
        offline: 'Could not load live menu settings. Tap refresh to retry.',
      }).message;
    }
    if (disposed || seq !== fetchSeq) return finishStaleLoad();
    loading = false;
    refreshing = false;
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
    await enqueueMutation(async () => {
      try {
        const res = await staffCall<{
          success?: boolean;
          items?: MenuOverridesMap;
          customItems?: SlimCustomMenuItemsMap;
        }>(
          'updateMenuOverride',
          { itemId, ...payload },
          // 150s: outlives the 120s server timeout; the server rewrites the
          // full menu docs (photos included) inside a transaction.
          { timeoutSecs: 150, prefix: 'Could not save menu change', offline: 'Could not save menu change. Please try again.' },
        );
        if (disposed) return;
        if (!res.ok) {
          if (res.kind === 'auth') {
            snack(res.message, { color: '#B3261E', seconds: 4 });
            return;
          }
          error = res.message;
          return;
        }
        if (res.data.success === true && res.data.items) {
          fetchSeq++;
          // The server now holds this price; the typed copy is no longer dirty.
          const variantPrices = payload.variantPrices as Record<string, unknown> | undefined;
          if (variantPrices && typeof variantPrices === 'object') {
            for (const label of Object.keys(variantPrices)) dirtyPrices.delete(dirtyPriceKey(itemId, label));
          } else if ('price' in payload) {
            dirtyPrices.delete(dirtyPriceKey(itemId));
          }
          overrides = res.data.items;
          if (res.data.customItems) {
            // Mutation responses are slim (no photos); merge over the
            // locally known full items so thumbnails survive the save.
            customItems = mergeSlimCustomMenuItems(customItems, res.data.customItems);
            rebuildCatalog();
          }
          writeCache('menu-config', { items: overrides, customItems });
          hasCachedMenu = true;
          snack(successMsg, { color: '#1E7A3C', seconds: 3 });
        } else {
          error = 'Could not save menu change. Please try again.';
        }
      } finally {
        busyIds.delete(itemId);
        if (!disposed) render();
      }
    });
  }

  async function submitCustomForm() {
    if (formSaving || !getStaff()) return;
    const name = formName.trim();
    if (name.length < 2) {
      formError = 'Enter an item name (at least 2 characters).';
      renderEditor();
      return;
    }
    const price = parsePesoInput(formPrice);
    if (price === null) {
      formError = `Enter a whole peso price between ₱1 and ₱${MAX_PESO}.`;
      renderEditor();
      return;
    }
    const savingGeneration = formGeneration;
    const wasEdit = Boolean(editingId);
    // Snapshot every payload field before queueing: the save may wait behind
    // a slower mutation while the user opens another form, and the queued
    // callback must still write the form that was actually submitted.
    const savingEditingId = editingId;
    const savingSectionId = formSectionId;
    const savingSubGroupId = formSubGroupId;
    const savingDescription = formDescription;
    const savingImageDataUrl = formImageDataUrl;
    const savingImageUnknownServerPhoto = formImageUnknownServerPhoto;
    formSaving = true;
    if (savingGeneration === formGeneration) formError = null;
    renderEditor();
    await enqueueMutation(async () => {
      try {
        const payload: Record<string, unknown> = {
          ...(savingEditingId ? { id: savingEditingId } : {}),
          name,
          price,
          sectionId: savingSectionId,
          ...(savingSectionId === 'drinks' ? { subGroupId: savingSubGroupId } : {}),
          description: savingDescription.trim(),
          // Unknown-but-present server photo: omit the key so the server
          // preserves the photo. A picked photo sends its data URL; an
          // explicit clear (or a new/photo-less item) sends null.
          ...(savingImageUnknownServerPhoto && !savingImageDataUrl
            ? {}
            : { imageDataUrl: savingImageDataUrl || null }),
        };
        const res = await staffCall<{
          success?: boolean;
          item?: CustomMenuItem;
          items?: MenuOverridesMap;
          customItems?: SlimCustomMenuItemsMap;
        }>('saveCustomMenuItem', payload, {
          timeoutSecs: 150,
          prefix: 'Could not save item',
          offline: 'Could not save item. Please check the fields and try again.',
        });
        if (disposed) return;
        if (!res.ok) {
          if (res.kind === 'auth') {
            snack(res.message, { color: '#B3261E', seconds: 4 });
            return;
          }
          // A failure from a save whose form was replaced mid-flight must not
          // paint its banner onto the newer form.
          if (formGeneration === savingGeneration) formError = res.message;
          return;
        }
        if (res.data.success === true && res.data.customItems) {
          fetchSeq++;
          if (res.data.items) overrides = res.data.items;
          customItems = mergeSlimCustomMenuItems(customItems, res.data.customItems);
          if (res.data.item) customItems[res.data.item.id] = res.data.item;
          rebuildCatalog();
          writeCache('menu-config', { items: overrides, customItems });
          hasCachedMenu = true;
          // Only close when the form on screen is still the one that was saved;
          // a form opened mid-save must survive this save completing.
          if (formGeneration === savingGeneration) closeForm();
          render();
          snack(wasEdit ? `${name} updated` : `${name} added to live menu`, { color: '#1E7A3C', seconds: 3 });
        } else {
          if (formGeneration === savingGeneration) formError = 'Could not save custom item. Please try again.';
        }
      } finally {
        formSaving = false;
        if (!disposed) renderEditor();
      }
    });
  }

  async function deleteCustom(itemId: string) {
    if (busyIds.has(itemId) || !getStaff()) return;
    const existing = customItems[itemId];
    if (!existing) return;
    busyIds.add(itemId);
    confirmDeleteId = null;
    error = null;
    renderList();
    await enqueueMutation(async () => {
      try {
        const res = await staffCall<{
          success?: boolean;
          items?: MenuOverridesMap;
          customItems?: SlimCustomMenuItemsMap;
        }>('deleteCustomMenuItem', { itemId }, {
          timeoutSecs: 150,
          prefix: 'Could not delete item',
          offline: 'Could not delete item. Please try again.',
        });
        if (disposed) return;
        if (!res.ok) {
          if (res.kind === 'auth') {
            snack(res.message, { color: '#B3261E', seconds: 4 });
            return;
          }
          error = res.message;
          return;
        }
        if (res.data.success === true && res.data.customItems) {
          fetchSeq++;
          if (res.data.items) overrides = res.data.items;
          customItems = mergeSlimCustomMenuItems(customItems, res.data.customItems);
          if (editingId === itemId) closeForm();
          rebuildCatalog();
          writeCache('menu-config', { items: overrides, customItems });
          hasCachedMenu = true;
          snack(`${existing.name} removed from menu`, { color: '#1E7A3C', seconds: 3 });
        } else {
          error = 'Could not delete custom item. Please try again.';
        }
      } finally {
        busyIds.delete(itemId);
        if (!disposed) render();
      }
    });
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
    const item = byId.get(itemId)?.item;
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
  let searchTimer = 0;

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    clearBtn.hidden = searchQuery.length === 0;
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      searchTimer = 0;
      if (!disposed) renderList();
    }, 120);
  }, { signal });

  clearBtn.addEventListener('click', () => {
    window.clearTimeout(searchTimer);
    searchTimer = 0;
    searchQuery = '';
    searchInput.value = '';
    clearBtn.hidden = true;
    searchInput.focus();
    renderList();
  }, { signal });

  root.addEventListener('input', (ev) => {
    const target = ev.target as HTMLElement;
    const field = target.closest<HTMLInputElement | HTMLSelectElement>('[data-field]');
    if (field) {
      const key = field.dataset.field;
      if (key === 'name') formName = field.value;
      else if (key === 'price') formPrice = field.value;
      else if (key === 'description') formDescription = field.value;
      return;
    }
    const input = target.closest<HTMLInputElement>('[data-price-input]');
    const row = input?.closest<HTMLElement>('[data-price-row]');
    if (row && input) {
      updatePriceRowButton(row);
      const key = dirtyPriceKey(row.dataset.itemId ?? '', row.dataset.variant);
      const parsed = parsePesoInput(input.value);
      if (parsed !== null && parsed === Number(row.dataset.current)) dirtyPrices.delete(key);
      else dirtyPrices.set(key, input.value);
    }
  }, { signal });

  root.addEventListener('change', (ev) => {
    const target = ev.target as HTMLElement;
    const field = target.closest<HTMLInputElement | HTMLSelectElement>('[data-field]');
    if (!field) return;
    const key = field.dataset.field;
    if (key === 'sectionId') {
      formSectionId = field.value;
      const wrap = editorEl.querySelector<HTMLElement>('[data-subgroup-wrap]');
      if (wrap) wrap.hidden = formSectionId !== 'drinks';
      return;
    }
    if (key === 'subGroupId') {
      formSubGroupId = field.value;
      return;
    }
    if (key === 'photo' && field instanceof HTMLInputElement) {
      const file = field.files?.[0];
      if (!file) return;
      formError = null;
      const generation = formGeneration;
      const photoGen = ++photoGeneration;
      void compressItemImage(file)
        .then((dataUrl) => {
          if (disposed || formGeneration !== generation || photoGeneration !== photoGen) return;
          formImageDataUrl = dataUrl;
          formImageUnknownServerPhoto = false;
          renderEditor();
        })
        .catch((err) => {
          if (disposed || formGeneration !== generation || photoGeneration !== photoGen) return;
          formError = err instanceof Error ? err.message : 'Could not process that photo.';
          renderEditor();
        });
    }
  }, { signal });

  root.addEventListener('submit', (ev) => {
    const form = (ev.target as HTMLElement).closest('form[data-custom-form]');
    if (!form) return;
    ev.preventDefault();
    void submitCustomForm();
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
      else if (actBtn.dataset.act === 'open-add') openAddForm();
      else if (actBtn.dataset.act === 'close-form') { if (!formSaving) closeForm(); }
      else if (actBtn.dataset.act === 'clear-photo') {
        photoGeneration++;
        formImageDataUrl = '';
        formImageUnknownServerPhoto = false;
        renderEditor();
      }
      return;
    }
    const editBtn = target.closest<HTMLElement>('[data-edit-custom]');
    if (editBtn) {
      const id = editBtn.dataset.editCustom ?? '';
      const existing = customItems[id];
      if (existing) openEditForm(existing);
      return;
    }
    const delBtn = target.closest<HTMLElement>('[data-delete-custom]');
    if (delBtn) {
      const id = delBtn.dataset.deleteCustom ?? '';
      if (!id) return;
      if (confirmDeleteId === id) {
        void deleteCustom(id);
      } else {
        confirmDeleteId = id;
        renderList();
      }
      return;
    }
    if (confirmDeleteId) {
      confirmDeleteId = null;
      renderList();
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
      const entry = byId.get(itemId);
      if (!entry) return;
      const currentOos = entry.isCustom
        ? Boolean(customItems[itemId]?.outOfStock)
        : Boolean(overrides[itemId]?.outOfStock);
      const nextOos = !currentOos;
      void saveMutation(
        itemId,
        { outOfStock: nextOos },
        nextOos ? `${entry.item.name} marked out of stock` : `${entry.item.name} back in stock`,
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
      const item = byId.get(itemId)?.item;
      if (!item) return;
      if (variant) {
        void saveMutation(itemId, { variantPrices: { [variant]: null } }, `${item.name} (${variant}) reset to default price`);
      } else {
        void saveMutation(itemId, { price: null }, `${item.name} reset to default price`);
      }
    }
  }, { signal });

  const cached = peekCache<{ items: MenuOverridesMap; customItems: CustomMenuItemsMap }>('menu-config');
  if (cached) {
    overrides = cached.items;
    customItems = cached.customItems;
    rebuildCatalog();
    loading = false;
    hasCachedMenu = true;
  }
  render();
  void loadOverrides();
  return () => {
    disposed = true;
    window.clearTimeout(searchTimer);
    unbindNav();
    ac.abort();
  };
}
