// Shared build-time inlined snippets for `/` and `/menu/` so both storefront
// pages keep single-RTT inline HTML without duplicating hand-minified blobs.
import liteProbeRaw from './lite-probe.js?raw';
import noteDialogCssRaw from './note-dialog.css?raw';
import stickyBarRaw from './sticky-bar.js?raw';
import noteDialogRaw from './note-dialog.js?raw';

/** Collapses formatting whitespace in readable CSS while keeping calc() spaces intact. */
export function compactCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{}:;,])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim();
}

export const LITE_PROBE_JS = liteProbeRaw.trim();
export const NOTE_DIALOG_CSS = compactCss(noteDialogCssRaw);
export const STICKY_BAR_JS = stickyBarRaw.trim();
export const NOTE_DIALOG_JS = noteDialogRaw.trim();
