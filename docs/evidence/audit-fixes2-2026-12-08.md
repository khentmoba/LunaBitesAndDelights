# Audit fixes 2 — 2026-12-08

Fixes for a delegated review that found 2 P1 bugs and 9 P2 bugs/performance/
reliability issues. Already-tracked production-gated items in
`docs/DEPLOYMENT_STATE.md` (App Check enforcement, legacy rules, PIN pepper,
KDS index, TTL overrides) were deliberately not touched.

## P1

1. **Multi-select flavour bundles were not validated server-side.**
   `tool/sync-menu-catalog.mjs` now emits `multiSelect {maxSelect,
   variantPrices}` per bundle item into the generated catalog, and
   `validateAndPriceItems` (in `functions/src/payments/create_checkout.ts`)
   parses the comma-joined label: 1..maxSelect distinct known flavours,
   price = (override base ?? catalog base) + sum of variant prices, with the
   base-price fallback honored only when `allowBasePriceFallback` is set.
   Labels are validated even on the `trustServerPricedItems` fast path.
   Regenerated with `npm run sync:menu`.
2. **Inactivity wipe fired in hidden phone tabs.** The menu, cart, checkout,
   and map pages now pass `{ pauseWhenHidden: true }` to `watchInactivity`,
   matching gcash/receipt. A visible idle kiosk still resets after 2m15s.

## P2

3. **Feedback Telegram duplicates.** `deliverFeedbackTelegramDetailed`
   reports delivered chat ids and accepts `skipChatIds`; both the submit
   path and the reconciler persist via `persistWithBackoff`
   ([0, 250, 500, 1000] ms, mirroring order notifications) and fall back to
   recording `telegramDeliveredChatIds` when the sent-persist exhausts, so a
   retry never re-sends to a chat that already got the note.
4. **Failed menu-config fetch looked like a verified empty config** on the
   kiosk menu page. `overridesReady` now resolves to `null` on failure;
   card taps and `?pick=` links toast "Could not load live prices — check
   your connection and try again." and do not proceed. The next tap/pick
   retries the fetch (`liveConfigOrRetry`) so a transient failure recovers
   in place instead of refusing until reload.
5. **Full menu doc (with base64 photos) on price-only paths.** Cart sync and
   checkout refresh now use `fetchPublicMenuConfig` (slim `menuPublic`,
   falling back to the full doc only when the slim result is empty/missing).
   Staff menu mutation callables return the slim custom-items projection;
   the staff menu manager merges it over locally known items and overlays
   the single saved item in full. The merge retains server-photo state: a
   locally known photo is preserved, a photo-less slim item drops a locally
   stale photo, and a server photo unknown locally keeps `hasImage: true`
   with no bytes — the edit form then omits the `imageDataUrl` key on save
   (server preserves the photo) unless the user explicitly picks or clears
   a photo, so editing can never silently delete an unseen server photo.
6. **Storefront photo loader re-downloaded on every peek after failure.**
   The inline loader in `app/src/pages/index.astro` records
   `photosFailedAt` and skips refetching for 60s.
7. **Staff photo upload decoded unbounded files.** `compressItemImage` now
   rejects non-images and files over 15 MB before `createObjectURL`
   (`assertImageFileWithinLimits`), and rejects decoded images over
   40 MP before drawing.
8. **Post-deploy smoke probed 2 of ~20 callables.** The merge workflow now
   probes every public callable with `{}`: HTTP 400 for public validators
   (`verifyStaff`, `createCheckoutSession`, `verifyCheckoutPayment`,
   `submitFeedback`, plus the original two), HTTP 401 for the thirteen
   `requireStaff`-gated callables (each verified to check staff auth first),
   and HTTP 401 for the unsigned `paymongoWebhook` POST (rejected at
   signature verification before any write).
9. **CDP tooling hung forever if Chrome died.** `tool/parity/cdp.mjs` and
   `tool/screenshot.mjs` reject all pending sends on socket close/error and
   time out each send after 30s; the screenshot tool retries the Chrome
   spawn up to 3 times on fresh port/profile; `tool/perf_probe.mjs` now
   routes through the shared `connectCdp` client instead of its own
   unguarded client.
10. **`publish_evidence.mjs` silently overwrote same-path evidence.** It now
    refuses to publish different content over an existing evidence-branch
    path (with a content-suffixed rename suggestion); identical content
    remains a no-op success.
11. **PR proof gate accepted nonexistent evidence paths.** The CLI in
    `tool/check_pr_proof.mjs` now verifies every referenced
    `docs/evidence/*.md` exists in the checked-out tree and fails naming
    the missing ones (`extractEvidenceRefs` normalizes links/URLs and
    stops at backtick/bracket/star wrapping so quoted or bold refs cannot
    skip the check).

## Verification (this session)

- `npm --prefix functions test` — 260 pass, 0 fail (was 254; +6 new tests:
  multi-select pricing, feedback persist/skip, slim mutation payload,
  catalog multi-select data).
- `npm --prefix app run build`, `npm --prefix app run lint`,
  `npm --prefix functions run lint` — pass.
- `node --test "test/site/*.test.mjs"` — 240 pass, 0 fail.
- `npm run ci` — all 14 executed steps passed (9 skipped), including
  Firestore rules emulator tests, derived-views emulator tests, and the
  emulator E2E order + staff + fees + nav flows in real Chrome.
- `publish_evidence.mjs` against a scratch bare remote: first publish
  succeeds; publishing changed content at the same path is refused and the
  evidence branch still holds the original bytes; republishing identical
  content succeeds as a no-op.
- `tool/perf_probe.mjs` completed a full throttled run (cold/warm/desktop/
  low-end/wifi/menu measures) through the shared CDP client.
- `tool/screenshot.mjs` captured the kiosk menu at 390/768/1440px and the
  storefront at 390px from the production build (see PR body). No visual
  redesign: incumbent Pink Order Pad rendering is unchanged; the UI changes
  are behavioral (idle pause, failed-config toast). The Impeccable detector
  flags only the pre-existing 3px pink rule (surface-brief contract) and
  existing storefront copy density — nothing introduced here.
