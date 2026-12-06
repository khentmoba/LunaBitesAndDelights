import { glyph, type IconName } from './icons.ts';

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T => root.querySelector<T>(sel)!;
export const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T[] => [...root.querySelectorAll<T>(sel)];
export const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c] ?? c);
export const icon = (name: IconName, cls = ''): string => `<span class="icon${cls ? ` ${cls}` : ''}" aria-hidden="true">${glyph(name)}</span>`;
export const isInlineImageUrl = (imageUrl?: string): boolean =>
  typeof imageUrl === 'string' && /^(data:image\/|https?:\/\/|\/)/.test(imageUrl);
export const itemThumb = (imageUrl?: string): string =>
  isInlineImageUrl(imageUrl) ? imageUrl! : `/kiosk/${imageUrl || 'images/luna_logo.webp'}`;
export const itemThumbAvif = (imageUrl?: string): string =>
  isInlineImageUrl(imageUrl) ? '' : `/kiosk/${(imageUrl || 'images/luna_logo.webp').replace(/\.webp$/i, '.avif')}`;
