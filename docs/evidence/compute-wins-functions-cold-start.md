# Compute wins: deep-import firebase-functions to cut cold-start load

## Problem

Every Cloud Functions instance loads `functions/lib/index.js`, which imported
`setGlobalOptions` from the `firebase-functions/v2` barrel and `logger` from
the `firebase-functions` root (24 source files). Both barrels load every v2
provider (alerts, database, eventarc, pubsub, storage, tasks, remoteConfig,
testLab, etc.) even though the handlers only use `https`, `firestore`,
`scheduler`, `options`, and `logger`.

Measured on this checkout (5 fresh Node processes, median):

| | Cold load | Modules | Heap |
|---|---:|---:|---:|
| Before | 377.5 ms | 501 | 22.0 MB |
| After | 231.3 ms | 474 | 17.4 MB |
| Change | **-146 ms (-39%)** | **-27 (-5.4%)** | **-4.6 MB (-21%)** |

`require('firebase-functions/v2')` alone loads 470 modules; the deep
`firebase-functions/v2/options` loads 8 and `firebase-functions/logger`
loads 3.

## Change

- `functions/src/index.ts`: import `setGlobalOptions` from
  `firebase-functions/v2/options`.
- All `functions/src/**/*.ts` logger imports: use
  `import * as logger from 'firebase-functions/logger'` instead of the
  `firebase-functions` root barrel.
- `functions/test/hardening_baseline.test.js`: add a source scan that fails
  if any `functions/src` file imports the `firebase-functions` or
  `firebase-functions/v2` barrel again.

## Verification

- `npm --prefix functions run build`: clean.
- `npm --prefix functions test`: all unit tests pass, including the new
  barrel-import guard.
- `npm run ci`: all executed steps pass, including the emulator rules +
  derived views suites and the real-browser e2e suites.
- Cold-load measurement: 5 fresh processes before/after, medians above.

## Risk

Low: import-path-only change. The deep imports are documented
`firebase-functions` entry points; handler options, secrets, and trigger
definitions are unchanged. No production data, rules, indexes, or secrets are
touched.
