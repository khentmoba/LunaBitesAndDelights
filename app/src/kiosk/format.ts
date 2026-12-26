// Shared display formatting. The runtime's locale formatters (`toLocaleString`,
// `toLocaleDateString`, `toLocaleTimeString`) rebuild option/ICU state on every
// call and are 15-60x slower than a manual formatter or a cached
// `Intl.DateTimeFormat` — a real cost on low-end tablets rendering hundreds of
// cards. Keep the output byte-identical to the previous `en-PH` calls.

/** Whole-peso display with thousands grouping: `₱1,234`. */
export function formatPeso(n: number): string {
  const value = Math.trunc(Number(n));
  if (!Number.isFinite(value)) return '₱0';
  const abs = Math.abs(value);
  if (abs >= 1e21) return `₱${value.toLocaleString('en-PH')}`;
  const digits = String(abs);
  let grouped = '';
  for (let i = 0; i < digits.length; i += 1) {
    if (i > 0 && (digits.length - i) % 3 === 0) grouped += ',';
    grouped += digits[i];
  }
  return `₱${value < 0 ? '-' : ''}${grouped}`;
}

/** `Dec 3` in Asia/Manila (UTC+8, no DST). */
export const PHT_SHORT_DATE = new Intl.DateTimeFormat('en-PH', {
  month: 'short',
  day: 'numeric',
  timeZone: 'Asia/Manila',
});

/** `12:05 PM` in Asia/Manila. */
export const PHT_CLOCK = new Intl.DateTimeFormat('en-PH', {
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'Asia/Manila',
});
