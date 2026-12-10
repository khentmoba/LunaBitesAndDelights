# Audit fixes — 2026-12-10 (scheduled max-thinking round)

Subagent audit (same model, max thinking) found 11 findings at `fd86414`.
Rebased onto latest `main` (`ee960b9`, #162/#164/#165) before fixing; F4/F8/F10/F11
were partly landed upstream — upstream versions kept, remainder fixed here.

## Findings fixed in this PR

- F1 (P1): rotated GCash session settlement (`bindingsVerified`, retention 5→20,
  verify pre-fetch gate removed).
- F2: GCash bounce clears stale idempotency key; already-paid races return
  `alreadyPaid`/`paidAmountMismatch`; client clear narrowed to stale messages (D5/D7).
- F3: password-login failure-slot refund on infrastructure throws.
- F5: Menu Manager slim-merge preserves cached photos (no 900KB refetch per load).
- F6: staff session bind retry with backoff; snapshot preserved on transient failure.
- F7: notification reconciler cursor-paging (1000-doc scanned cap).
- F9: PIN-update conflict check fingerprint-narrowed.
- Timeouts: reports/feedback 120s server, 150s staff clients (D2).
- Regression tests: F1 settlement, F3 refund, F7 paging, F10 fallback paging, F2 narrowing.

## Validation (observed this session)

- `npm run ci` (full, after rebase + D5/D7 fixes): all 14 executed steps passed —
  site build/typecheck/lint/storefront tests, functions tests, Firestore rules
  (emulator), derived views (emulator), E2E order + staff + fees + nav (emulator, real Chrome).
- Targeted suites: payment reconciliation + staff auth + telegram notification — 133 passed.
- Review loop (Ember reviewer, max thinking, 3 rounds + triage):
  D1 verify-gate fixed, D2 deadlines fixed, D5/D7 bounce handling fixed, D6 comment fixed;
  D3/D4 ignored (tests-only for already-landed F4/F10; documented F5 tradeoff).
