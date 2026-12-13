// Page-boot signal for the kiosk boot watchdog (public/kiosk/boot-watchdog.js).
//
// Every kiosk page module imports this first, so `__lunaKioskBooted` means
// "this page's own chunk loaded and ran" — not merely that the shared layout
// chunk did. Astro builds the layout script and each page script as separate
// chunks; signalling from the layout (the original cut) left a page-chunk-only
// failure inert with no banner (review round 2, D5). The watchdog also
// captures /_astro/ script resource errors directly as a second signal.
(window as unknown as { __lunaKioskBooted?: boolean }).__lunaKioskBooted = true;
