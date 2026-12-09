// APG radio-group keyboard pattern shared by every role="radio" group on
// the kiosk (checkout tiles, item-sheet options, feedback chips): one
// tab stop (roving tabindex on the checked option), Arrow keys move and
// select, Home/End jump to the ends. Without it, ARIA radio semantics
// promise arrow-key behaviour the click-only handlers never delivered.
export interface RadioGroupOptions {
  /** Selector for the radio options inside the group container. */
  itemSelector: string;
  /** Reads the checked index (or -1). */
  checkedIndex: () => number;
  /** Selects the option at `index` (0-based among non-disabled items). */
  select: (index: number) => void;
  /** Called after selection so callers can re-render / move focus. */
  onSelect?: (el: HTMLElement) => void;
}

/** True when an element can participate in radio navigation: not disabled and not hidden. */
export function isRadioEnabled(el: HTMLElement): boolean {
  return !(el as HTMLButtonElement).disabled
    && el.getAttribute('aria-disabled') !== 'true'
    && !el.hidden;
}

/** Applies roving tabindex to `items`: the checked one (or the first enabled) is tabbable. */
export function applyRadioTabindex(items: HTMLElement[], checkedIdx: number): number {
  const enabled = items.filter(isRadioEnabled);
  const active: HTMLElement | undefined = enabled[checkedIdx] ?? enabled[0];
  for (const el of items) el.tabIndex = el === active ? 0 : -1;
  return active === undefined ? -1 : enabled.indexOf(active);
}

/** Next index for an arrow/Home/End key, or -1 when the key is not a radio nav key. */
export function radioNavIndex(key: string, current: number, count: number): number {
  if (count <= 0) return -1;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (current + 1) % count;
    case 'ArrowLeft':
    case 'ArrowUp':
      return (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return -1;
  }
}

/**
 * Wires keyboard navigation on a radiogroup container. Delegated `keydown`
 * on the container; returns a disposer. Items are re-read on every keydown
 * and tabindex application so dynamic sheets stay correct.
 */
export function wireRadioGroup(container: HTMLElement, opts: RadioGroupOptions): () => void {
  const items = () => Array.from(container.querySelectorAll<HTMLElement>(opts.itemSelector));
  const enabledItems = () => items().filter(isRadioEnabled);
  applyRadioTabindex(items(), opts.checkedIndex());
  const onKeydown = (ev: KeyboardEvent) => {
    const target = ev.target as HTMLElement;
    const enabled = enabledItems();
    const current = enabled.indexOf(target);
    if (current < 0) return;
    const next = radioNavIndex(ev.key, current, enabled.length);
    if (next < 0) return;
    ev.preventDefault();
    opts.select(next);
    applyRadioTabindex(items(), opts.checkedIndex());
    const el = enabled[next] as HTMLElement | undefined;
    el?.focus();
    if (el) opts.onSelect?.(el);
  };
  container.addEventListener('keydown', onKeydown);
  return () => container.removeEventListener('keydown', onKeydown);
}
