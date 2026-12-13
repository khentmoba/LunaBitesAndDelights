import { glyph, type IconName } from './icons.ts';

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Throws loudly when a selector matches nothing, so markup drift surfaces at
 *  the lookup itself instead of as a far-away TypeError on a field tablet. */
export const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T => {
  const el = root.querySelector<T>(sel);
  if (!el) throw new Error(`missing element: ${sel}`);
  return el;
};
export const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T[] => [...root.querySelectorAll<T>(sel)];
export const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c] ?? c);
export const icon = (name: IconName, cls = ''): string => `<span class="icon${cls ? ` ${cls}` : ''}" aria-hidden="true">${glyph(name)}</span>`;
export const isInlineImageUrl = (imageUrl?: string): boolean =>
  typeof imageUrl === 'string' && /^(data:image\/|https?:\/\/|\/)/.test(imageUrl);
export const itemThumb = (imageUrl?: string): string =>
  isInlineImageUrl(imageUrl) ? imageUrl! : `/kiosk/${imageUrl || 'images/luna_logo.webp'}`;
export const itemThumbAvif = (imageUrl?: string): string =>
  isInlineImageUrl(imageUrl) ? '' : `/kiosk/${(imageUrl || 'images/luna_logo.webp').replace(/\.webp$/i, '.avif')}`;
