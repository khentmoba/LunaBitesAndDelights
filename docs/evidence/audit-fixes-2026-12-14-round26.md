# Audit fixes — 2026-12-14 round 26 (B-1, B-2, B-3, P-1, P-2)

Source: max-thinking subagent audit (same model) of `functions/src/`,
`app/src/`, service workers, hosting rules, and CI. It found no
critical/high/medium bugs; the five low-severity items below were fixed.
Review loop: round 1 CHANGES (D1 blocker: escape missing from ready state),
round 2 SHIP. D3/D4/D5 triaged as ignorable nits.

## Findings and fixes

- **B-1 (bug)** — `/menu/` Menu JSON-LD kept out-of-stock items advertised.
  `patchLd` in `app/src/storefront/menu-overrides.js` now drops
  `hasMenuItem` entries whose row the override pass hid (`aria-hidden` /
  `display:none`); visible behavior unchanged, prices still patched.
  Proof: `test/site/menu-overrides.test.mjs` built-page test now asserts
  e6/e7 ("Choco Oreo Ice Cream", "Vanilla Cheese Ice Cream") are absent
  from the Menu JSON-LD while in-stock items remain.
- **B-2 (reliability)** — Receipt status poll could 429 legitimate tabs
  behind one carrier NAT (`PROBE_MEM_MAX = 512` per IP per minute).
  `functions/src/orders/order_status.ts`: with a derivable IP the in-memory
  gate now keys on IP+docId (one NAT, one order) with
  `PROBE_MEM_SCOPED_MAX = STATUS_PROBE_RATE_MAX` (2400) —
  the ceiling the Firestore probe limiter already enforces. Forged
  single-doc floods are still shed pre-read at that bound; cross-doc
  floods still pay their read, bounded by instance concurrency.
  Proof: `functions/test/order_status.test.js` new scoped-bucket test
  (513th scoped charge passes; broad bucket still trips at 513).
- **B-3 (reliability)** — GCash page "trap" when the verify callable refuses
  `permission-denied` on a PAID order whose handoff lost its status token
  (Cancel/Back correctly stay blocked — converting a possibly-paid order
  to Cash would duplicate settled money). `app/src/pages/kiosk/gcash.astro`
  gains a "Leave without paying" escape in the ready, error, and review
  states: it clears only the PENDING handoff, keeps the checkout draft and
  idempotency anchors, and never sets `gcashCancelled`, so no Cash
  conversion can occur and a resubmit dedupes to the same order.
  Proof: `test/site/kiosk.test.mjs` leave-escape structural test;
  screenshot below.
- **P-1 (performance)** — `/` and `/menu/` each carried a duplicated
  hand-minified CSS blob. The byte-identical blocks now live once in
  `app/src/storefront/inline.ts` (`STOREFRONT_*_CSS`); both pages still
  inline the composed string (single-RTT storefront design unchanged).
  Proof: recomposition from the shared constants verified byte-identical
  to the pre-change CSS for both pages; screenshots unchanged.
- **P-2 (performance/reliability)** — `recordPaymentException`'s
  non-transactional fake path wrote rows with NO `status` on read failure,
  so every such row kept `countOpenPaymentExceptions`' bounded
  missing-status scan alive forever. `functions/src/payments/paymongo.ts`
  now retries the read once and always commits a stamped row (RESOLVED
  preserved when seen; OPEN otherwise). The production transaction path
  still throws on read failure (webhook 500 → redelivery). The
  missing-status population can now only shrink; retiring the count scan
  stays operator-gated on a clean backfill dry-run
  (`docs/DEPLOYMENT_STATE.md` §8 A3). The existing D6 test was updated to
  the new contract.
  Proof: `functions/test/audit_fixes.test.js` D6 + P-2 tests.

## Verification

- `npm run ci` (local): all 15 executed steps pass — functions
  `tsc` + ESLint promise checks + 405 unit tests, app `astro check` + lint,
  storefront build, site tests (incl. the new B-1/B-3 tests), Firestore
  rules emulator tests, derived-views emulator tests, E2E
  order + staff + fees + nav (emulator, real Chrome). PR-context steps
  (service-worker bump guard, PR proof) run in GitHub CI.
- UI evidence (published to the `evidence` branch by
  `tool/publish_evidence.mjs` at commit `70e8215`):
  - Menu at 390/768/1440 — visually identical (P-1 byte-identical CSS):
    - https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-menu-390.png?raw=true
    - https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-menu-768.png?raw=true
    - https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-menu-1440.png?raw=true
  - GCash error state at 390/768 showing the new escape button (B-3):
    - https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-gcash-error-390.png?raw=true
    - https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-14-gcash-error-768.png?raw=true
- Rebased onto `origin/main` (`cfded562`, round-25 merge): the
  menu-overrides whole-line conflict was resolved by re-applying only the
  `patchLd` hunk onto upstream's rewritten override loader; CI re-run green
  after rebase (one cold-start E2E order flake passed on re-run).

## Not changed (deliberately)

- Retiring the OPEN-exception missing-status scan: still operator-gated on
  a clean backfill dry-run (`missingStatusFound: 0`) per
  `docs/DEPLOYMENT_STATE.md` §8 A3 — P-2 removes the writer-side cause so
  the population can shrink to that point.
- Staff layout CSS, App Check enforcement, `STAFF_PIN_PEPPER`, GCash
  dormant kill switch: documented accepted risks, untouched.
- Review nits D3 (duplicate test coverage), D4 (no-IP probe ceiling;
  Cloud Run always yields an IP), D5 (empty MenuSection in patched
  JSON-LD; schema-valid), D6 (fail-closed probe-map saturation shedding),
  D7 (leave clickable during an in-flight verify; outcomes benign): left
  as follow-ups.
