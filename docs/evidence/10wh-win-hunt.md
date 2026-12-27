# 10WH (10x Win Hunt) - runtime performance pass

Branch: `t3/10x-win-hunt-single-agent-deepseek-v4-1`
Measured on the local checkout (Node 24, headless Chrome, jsdom). All numbers are
before/after on the same machine and workload; the before runs were taken with
the changes stashed and the app/functions rebuilt. The follow-up hardening pass
re-measured the changed wins; numbers vary a few percent with CPU load.

## Ranked wins

| # | Win | Surface | Before | After | Factor | Risk |
|---|---|---|---:|---:|---:|---|
| 1 | KDS board keyed card patching | Rendering (staff KDS, 200 cards, 6x CPU) | 147.84 ms per column update | 0.07 ms per changed card | **~2,100x** on the DOM step | Low |
| 2 | Staff PIN login/update indexed fingerprint lookup | Database (500 staff accounts) | 1001 doc reads / 21 queries (first wrong PIN); 500 / 10 (second) | 1 read (seed check) / 3 queries; 0 / 2 | **~500-1000x fewer reads** | Low |
| 3 | Storefront home masked photo fetch | Network (20 custom photos) | 847,848 B | 42,582 B | **19.9x fewer bytes** | Low |
| 4 | Cached Intl formatters + fast peso formatting | Rendering (notes/payments/KDS) | 437.2 ms (2000 note times); 307 ms (2000 exception times); 14.7 ms (20k pesos) | 7.3 ms; 7.9 ms; 5.1 ms | **60x / 39x / 2.9x** | Low |
| 5 | Menu Manager keyed card patching | Rendering (75-card catalog) | 166 added/removed nodes (toggle), 83 (search); 158.4 ms | 18 / 8; 114.6 ms | **9-10x fewer DOM replacements** | Low |
| 6 | KDS feed single signature pass | Rendering / CPU | 2x `kdsOrderSignature` per order per publish | 1x | **2x signature work** | Low |
| 7 | KDS elapsed refresh Map lookup | Rendering (30 s tick, 200 cards) | O(cards x orders) `find` per card | O(cards + orders) | **~200x fewer comparisons** | Low |

Overall merge danger: **Low**. No Firestore rules, indexes, secrets, or deploy
config changed.

## Hardening pass (risk reduction to Low)

The first pass shipped the wins with Medium / Low-Medium risk on wins 1, 2, 3,
and 5. This pass closes the edge cases below without giving up the measured
wins.

- **Win 1 (KDS keyed patching).** Duplicate or missing card ids now force the
  full-rebuild fallback instead of corrupting keyed state; a malformed card
  template also falls back to a full rebuild. Focus is captured once before any
  board DOM work and restored after patching, so focus follows a replaced or
  moved card to the same control (item check button, status button, ticket,
  copy, retry, fee, cancel, phone, map). Scroll position is preserved, empty
  and non-empty transitions clear stale `.klist`/`.kempty` nodes, and the
  elapsed-time Map keeps first-occurrence semantics.
- **Win 2 (Staff PIN indexed lookup).** `allStaffAccountsFingerprinted()` runs
  the fingerprinted count before the total count so a legacy account added
  between queries fails closed to the legacy scan. Login re-queries the
  fingerprint index once before the dummy scrypt, closing the race where a
  concurrent backfill stamps a matching fingerprint after the first query.
  `updateStaffPin()` checks fingerprint candidates first, then scans legacy
  accounts fresh (no 30 s scan cache) when the collection is not fully
  fingerprinted, so a stale fingerprint candidate cannot hide a legacy account
  holding the same PIN. The transaction still guards concurrent PIN updates.
- **Win 3 (Storefront masked photo fetch).** Pending ids are validated against
  the custom-id shape before building field paths, so an odd id skips the mask
  and uses the full-doc fallback. The mask query joins with `?` or `&` based on
  the endpoint, one 8 s deadline covers masked plus fallback fetches, and a
  partial or failed masked read falls back to the full doc. The in-page promise
  is keyed by the pending-id fingerprint so a new pending set starts a new load;
  failed loads only clear the promise they own. In-page refresh updates the
  row's photo fingerprint and marks changed photos pending, and a cached full
  doc is only reused when its `updatedAt` matches the pending rows.
- **Win 5 (Menu Manager keyed patching).** Duplicate ids and malformed card
  templates fall back to a full rebuild; removed groups clear their cached card
  HTML. Focus restore now covers edit and delete buttons as well as price
  inputs and save/reset/toggle buttons, and a pending focus target is remembered
  across a busy render where the control is temporarily disabled so focus
  returns when it re-enables. Delete confirm, delete completion, stock toggle,
  search-to-one, empty search, and clear-search paths are covered by tests.

## 1. KDS board keyed card patching (biggest win)

**What was slow.** `renderBoard()` rebuilt each column with
`listEl.innerHTML = html` whenever any card in that column changed. On a busy
board (200 cards, ~797 KB of card HTML, ~15,000 DOM nodes) every new order or
status tap re-parsed the whole column. The existing card HTML cache only saved
string building, not DOM parsing.

**Fix.** `kds-view.ts` exposes `renderKdsColumnCards()` (keyed card HTML) and
`kds.ts` patches only changed cards via `patchColumnList()`: unchanged cards
keep their DOM node, changed cards are replaced, removed cards are removed, and
order changes move nodes without re-parsing. `columnUnchanged()` replaces the
old joined-HTML comparison, so unchanged columns do no DOM work at all.
Unkeyable columns (missing or duplicate ids) and malformed templates fall back
to a full rebuild. Focus is captured before the board update and restored after
patching; scroll position and empty/truncated states are preserved.

**Measured (headless Chrome, 6x CPU, 200 real `renderKdsCard` cards):**

| Step | Before | After |
|---|---:|---:|
| Replace whole column (`innerHTML`) | 147.84 ms | - |
| Patch one changed card | - | 0.07 ms |

jsdom 200-card update: average update 40.6 ms, unchanged card DOM node identity
is preserved after the fix (was replaced before).

**Tests.** `test/site/staff.test.mjs` covers unchanged-card DOM identity,
reorder/removal/addition DOM order, scroll preservation, focus following a
replaced card to the same item button, empty-to-non-empty transitions, and the
id-less full-rebuild fallback.

**Bad conditions.** Empty board, truncated board, wide/tabs layout flips,
History toggle, busy/disabled card state, duplicate/missing ids, and focus
restoration are covered by the staff tests. A dropped connection still falls
back to the existing polling/cache path.

## 2. Staff PIN login/update indexed fingerprint lookup

**What was slow.** On an index miss (every wrong PIN, and any account without a
`staff_pin_index` doc), `verifyPinLoginReserved()` scanned all `staff_accounts`
(up to 500 docs, paged 50 at a time), then re-scanned all of them again when
the candidate set was empty (the L3 bypass). `updateStaffPin()` also scanned
every account for PIN uniqueness. With 500 fingerprinted accounts, a wrong PIN
cost 1001 doc reads / 21 queries on the first attempt and 500 reads / 10
queries on the next.

**Fix.** `verify_staff.ts` now:
- queries `staff_accounts` by `pinFingerprint` (single-field index) for the
  attempted PIN's peppered/legacy fingerprints, so only matching accounts are
  read;
- checks whether every account is fingerprinted with two cheap count
  aggregations (`where('pinFingerprint', '>', '').count()` then `count()`) and
  skips the legacy scan when so;
- caches only the legacy (never-fingerprinted) docs for the existing 30 s
  scan-cache window, and keeps the L3 refetch for a cached empty legacy set;
- re-queries the fingerprint index once before the dummy scrypt, closing the
  concurrent-backfill race;
- uses the same fingerprint query in `updateStaffPin()`'s conflict check, then
  scans legacy accounts fresh when the collection is not fully fingerprinted.

**Measured (fake Firestore, 500 fingerprinted accounts, wrong PIN):**

| Metric | Before | After |
|---|---:|---:|
| First wrong PIN: `staff_accounts` doc reads | 1001 | 1 (seed check only) |
| First wrong PIN: staff queries | 21 | 3 (seed, fingerprint, race retry) |
| Second wrong PIN: doc reads | 500 | 0 |
| Second wrong PIN: staff queries | 10 | 2 (fingerprint, race retry) |

**Tests.** `functions/test/staff_auth.test.js` covers the 500-account read
counts, the concurrent-backfill retry, the legacy-account scan fallback, and
`updateStaffPin` with a stale fingerprint candidate plus a legacy account
holding the PIN, followed by the fully fingerprinted indexed path.

**Bad conditions.** Legacy accounts without a fingerprint still log in through
the bounded scan fallback; a stale scan-cache hit is re-read before accepting;
minimal test fakes without `where()`/`count()` fall back to the old scan;
concurrent backfill and concurrent PIN updates are guarded by the retry query
and the transaction.

## 3. Storefront home masked photo fetch

**What was slow.** The storefront home page's lazy photo loader
(`app/src/storefront/home-overrides.js`) fetched the full
`config/menuOverrides` doc (~900 KB of base64 photos for every custom item)
just to show the pending custom-item thumbnails. The kiosk/staff already used
a Firestore REST field mask (M4); the storefront was missed.

**Fix.** The loader requests only
`mask.fieldPaths=customItems.<id>.imageDataUrl` for the pending ids, applies
the returned photos, and falls back to the full doc when the masked read does
not supply every pending id. Pending ids are validated before building field
paths, one 8 s deadline covers masked plus fallback fetches, the in-page
promise is keyed by the pending-id fingerprint, and in-page refresh updates the
row's photo fingerprint so changed photos bypass the stale mirror. A cached
full doc is reused only when its `updatedAt` matches the pending rows.

**Measured (jsdom, 20 custom items with 42 KB photos, one pending peek):**

| Metric | Before | After |
|---|---:|---:|
| Response bytes fetched for the peek | 847,848 B | 42,582 B |
| Requests | full `menuOverrides` doc | masked `menuOverrides?mask.fieldPaths=...` |

**Tests.** `test/site/menu-overrides.test.mjs` covers the masked request,
partial masked read fallback, masked error fallback, invalid-id mask skip,
in-page refresh invalidation, warm mirror reuse, and same-id photo replace.

**Bad conditions.** Masked read returns nothing, partial data, or an HTTP
error: the full-doc fallback still applies the photo. Warm mirror answers
without a network request; same-id photo replace and in-page refresh bypass the
stale mirror; invalid ids skip the mask instead of sending a malformed field
path; a new pending set starts a new load instead of reusing a resolved
promise.

## 4. Cached Intl formatters + fast peso formatting

**What was slow.** `formatNoteTime()` and `formatExceptionTime()` called
`toLocaleDateString`/`toLocaleTimeString` with options and `timeZone` on every
card render; `peso`/`pesoText` called `toLocaleString('en-PH')` on every price.
The runtime rebuilds locale/ICU state per call, which is much slower on old
Android WebViews.

**Fix.** `app/src/kiosk/format.ts` adds a manual whole-peso formatter
(`formatPeso`, byte-identical output for the app's price range) and cached
`Intl.DateTimeFormat` instances for PHT short date/clock. `notes.ts`,
`payments.ts`, `receipt-status.ts`, `checkout-submit.ts`, `cart.ts`, `fees.ts`
and `kds-data.ts` use them; `payments.ts` also caches its centavo
`Intl.NumberFormat`.

**Measured (Node, same process, latest run):**

| Workload | Before | After | Speedup |
|---|---:|---:|---:|
| 2,000 `formatNoteTime` calls | 437.2 ms | 7.3 ms | **60x** |
| 2,000 `formatExceptionTime` calls | 307 ms | 7.9 ms | **39x** |
| 20,000 `pesoText` calls | 14.7 ms | 5.1 ms | **2.9x** |
| 200 KDS cards (`renderKdsCard`) | 4.53 ms | 3.48 ms | **1.3x** (larger on old devices) |

Earlier runs measured 332.9 -> 4.5 ms (75x) for note times and 14.2 -> 5.6 ms
(2.5x) for peso text; the ratio moves with CPU load.

**Bad conditions.** Output is byte-identical for the tested PHT instants and
peso values (`test/site/kiosk.test.mjs`, `payments.test.mjs`,
`feedback.test.mjs`, `audit-fixes-round4.test.mjs` all pass).

## 5. Menu Manager keyed card patching

**What was slow.** `renderList()` replaced every card in a group on every
render (`updateCardInPlace` unconditionally created a `<template>`, parsed the
card HTML and `replaceWith`-ed the node), even when only one item's busy/stock
state changed. A stock toggle on a 75-card catalog replaced ~166 DOM nodes
across the two renders.

**Fix.** `menu-manager.ts` keeps `lastCardHtml` per item id and skips cards
whose HTML is unchanged; a keyed `patchGroupCards()` handles filter changes
(removed/added/reordered cards) without rebuilding unchanged cards. Duplicate
ids and malformed templates fall back to a full rebuild, removed groups clear
their cached card HTML, and focus restore covers edit/delete buttons plus a
pending target across busy renders where the control is temporarily disabled.

**Measured (jsdom, 75-card catalog):**

| Action | Before | After |
|---|---:|---:|
| Stock toggle: added/removed nodes | 166 / 166 | 18 / 18 |
| Stock toggle: elapsed | 158.4 ms | 114.6 ms |
| Search `"a"`: added/removed nodes | 83 / 83 | 8 / 8 |

**Tests.** `test/site/staff.test.mjs` covers unchanged-card DOM identity,
delete-confirm card replacement with focus restored to the delete button,
delete completion, stock toggle with focus following the busy toggle, search
filtering to one card while preserving its DOM node, empty search, and clear
search.

## 6. KDS feed single signature pass

`publish()` previously called `kdsSnapshotSignature(orders)` (which stringifies
every order) and then called `kdsOrderSignature(o)` again for every order to
build `cardSignatures`. It now computes each order's signature once and reuses
it for both. 200 orders: 0.25 ms per signature pass saved per publish (2x less
signature work).

## 7. KDS elapsed refresh Map lookup

`refreshElapsedTimes()` (30 s tick) called `byId(id)` per card, and `byId` did
`snap.orders.find(...)` - O(cards x orders). It now builds one `Map` per tick
and does O(1) lookups (200 cards: ~40,000 comparisons -> 200 lookups).

## Verification

- `npm --prefix app run check` - 0 errors.
- `npm --prefix app run lint` - clean.
- `npm --prefix functions run build && npm --prefix functions run lint` - clean.
- `node --test "test/site/*.test.mjs"` - 386/386 pass.
- `node --test "functions/test/*.test.js"` - 416/416 pass.
- `npm run ci` - all 15 executed steps passed locally (functions, rules,
  derived views, site, e2e); the 2 PR-context steps run in GitHub checks.
