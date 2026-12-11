# Audit 2026-12-11 — bugs / performance / reliability follow-through

Second-opinion audit (read-only subagent, same model at max thinking) produced 12
findings. Every finding was re-verified against the live code and, where it was a
production-state claim, against live production with the read-only drift scripts.
Several "high" findings had already been resolved in production by the time the
audit was triaged — the indexes deploy and the derived-views backfill have both
landed. This file records the per-finding disposition and the concrete E2E evidence
for the code fixes that shipped in this PR.

## Disposition per finding

| ID | Severity | Disposition | Evidence |
|---|---|---|---|
| B-1 | high | **Already fixed in prod** — KDS `(status, ts)` composite is live | `check:indexes-drift` OK (2026-12-11); `check:prod-config` health ok |
| P-1 | high | **Already fixed in prod** — derived-views backfill ran (`stats_meta/dailyStats.backfilledAt` present) | Firestore REST read 2026-12-11: fields `backfilledAt,ordersRead` |
| P-2 | medium | **Already fixed in prod** — same indexes deploy retires the unordered fallback | `check:indexes-drift` OK |
| R-1 | medium | **Already fixed in prod** — all 8 `expireAt` TTL overrides live | `check:indexes-drift` OK; `check:prod-config` `ttlOverrides` all `ttl: true` |
| P-3 | medium | **Already fixed in prod** — `(status, lastSeenAt)` composite live | `check:indexes-drift` OK |
| R-2 | medium | **Fixed in code** — oldest-first sweep via the now-live index, missing-index doc-ID fallback retained | `functions/src/orders/expire_unpaid.ts`; tests below |
| R-3 | medium | **Visibility fix in code; provisioning owner-gated** — strict gate now surfaces the unprovisioned pepper without failing on the known pending state | `functions/scripts/check-prod-config.js` `evaluateStaffPinPepperHealth`; test in `functions/test/prod_config.test.js` |
| R-4 | medium | **Not flipped** — App Check enforcement stays OFF pending Console token metrics (repo rule, DEPLOYMENT_STATE §3) | No `enforceAppCheck` added; owner decision recorded in PR |
| B-2 | low (a11y) | **Fixed in code** — category chips 44px (was 34px) | Screenshots below at 320/390/768/1440 + png_diff |
| R-5 | low | **Fixed in code** — local fallback secret scan replaces the silent SKIP on Windows/macOS | `tool/local-secret-scan.mjs` + `tool/ci-local.mjs`; test in `test/site/ci-local.test.mjs` |
| R-6 | low | **Fixed in code** — legacy sessionStorage handoff dropped on read (no `at` envelope ⇒ no proven age) | `app/src/kiosk/handoff.ts`; test in `test/site/kiosk.test.mjs` |
| P-4 | low | **Fixed in code** — server self-seed deleted (`config/menuPublic` confirmed live); full-doc fallback kept as pricing safety net, reads stay read-only | `functions/src/menu/overrides.ts`; test in `functions/test/menu_overrides.test.js` |

## Production-state verification (read-only, 2026-12-11)

- `npm --prefix functions run check:indexes-drift` →
  `OK: all 4 composite index(es) and 8 TTL override(s) ... are live in production.`
  (3 orphan `pasugo_*` composites also live — SEC-02 deletion still pending an
  indexes deploy that drops them; harmless, empty collections.)
- `npm --prefix functions run check:prod-config` → `health: { ok: true, issues: [] }`,
  `STAFF_PIN_PEPPER` absent from Secret Manager (confirms R-3 pending state),
  ruleset `3f7fa2fe` matches repo, all 8 TTLs `true`.
- Firestore REST reads (read-only): `config/menuPublic` EXISTS with
  `items,customItems` fields (unlocks P-4); `stats_meta/dailyStats` HAS
  `backfilledAt` (P-1 resolved).

## Code-fix evidence

### B-2 — 44px category chips (UI)

Screenshots captured with `node tool/screenshot.mjs --serve build/app` before and
after, at the supported viewports, published to the `evidence` branch:

**Before (34px chips):**
![audit-2026-12-11-kiosk-menu-before-320.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-11-kiosk-menu-before-320.png?raw=true)
![audit-2026-12-11-kiosk-menu-before-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-11-kiosk-menu-before-390.png?raw=true)
![audit-2026-12-11-kiosk-menu-before-768.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-11-kiosk-menu-before-768.png?raw=true)
![audit-2026-12-11-kiosk-menu-before-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-11-kiosk-menu-before-1440.png?raw=true)

**After (44px chips; sidebar at ≥1000px unchanged):**
![audit-2026-12-11-kiosk-menu-after-320.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-11-kiosk-menu-after-320.png?raw=true)
![audit-2026-12-11-kiosk-menu-after-390.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-11-kiosk-menu-after-390.png?raw=true)
![audit-2026-12-11-kiosk-menu-after-768.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-11-kiosk-menu-after-768.png?raw=true)
![audit-2026-12-11-kiosk-menu-after-1440.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-11-kiosk-menu-after-1440.png?raw=true)

Diff (390px, chips band only):
![audit-2026-12-11-kiosk-menu-after-390-diff.png](https://github.com/khentmoba/LunaBitesAndDelights/blob/evidence/docs/evidence/audit-2026-12-11-kiosk-menu-after-390-diff.png?raw=true)

### R-2 — oldest-first stale-unpaid sweep

`sweepExpiredOrders` now tries `where('paymentStatus','in',[…]).orderBy('timestamp')`
first (served by the live composite). On `FAILED_PRECONDITION` it degrades to the
doc-ID cursor rotation instead of failing the daily run, and clears any stale
cursor on a successful oldest-first run. Per-doc transactional re-check unchanged,
so ordering never affects correctness. Proven by:

- `functions/test/hardening_baseline.test.js` — primary path asserts
  `orderBy('timestamp')`; new fallback test throws code 9 on the oldest-first
  attempt and asserts the doc-ID fallback still expires.
- `functions/test/audit_fixes.test.js` — M2 rotating-cursor tests now force the
  fallback path (throw code 9 on `timestamp`) and still prove resume/wrap.

### R-6 — legacy handoff TTL drop

`load()` for durable keys no longer returns the bare legacy `sessionStorage`
copy. It deletes the copy and returns `null`: an entry without an `at` envelope
has no provable age, and a pre-upgrade receipt must not resurface indefinitely
on a shared tablet. Proven by `test/site/kiosk.test.mjs` (F9 test updated:
legacy copy dropped + removed).

### P-4 — self-seed removed

`loadMenuConfig` no longer `create()`s `config/menuPublic` on a read. The
full-doc fallback remains (missing slim doc ⇒ fall back, never fail pricing),
and staff mutations still write both docs in one transaction, so the slim
projection cannot drift from a stale read. Proven by
`functions/test/menu_overrides.test.js` ("never writes config/menuPublic on a
read": zero `create`/`set` calls recorded).

### R-5 — local secret-scan fallback

`tool/local-secret-scan.mjs` scans the working-tree diff (added lines + untracked)
for high-precision secret shapes (same families/examples allowlisted as
`.gitleaks.toml`: public Firebase browser key, test fixtures). `tool/ci-local.mjs`
runs it in place of the Linux-only gitleaks step on Windows/macOS with the same
PASS/FAIL + job-stop semantics; full gitleaks remains the CI authority. Proven by:

- `node tool/local-secret-scan.mjs` → `PASS (working tree (git diff HEAD) + untracked)`
- `node tool/local-secret-scan.mjs --all` → `PASS (whole tree)`
- `test/site/ci-local.test.mjs` new test: scanner trips on fake Stripe/GitHub
  tokens, ignores placeholders + the public browser key, redacts values.

### R-3 — PIN pepper visibility

`evaluateStaffPinPepperHealth` reports the unprovisioned pepper as a NOTE in the
strict prod-config output (never fails the gate while provisioning is
owner-gated, since binding first would break the auto-deploy). Proven by
`functions/test/prod_config.test.js` (missing / disabled / provisioned cases).

## Commands run

- `npm --prefix functions run check:indexes-drift` → OK (4 composites + 8 TTLs live)
- `npm --prefix functions run check:prod-config` → health ok, issues []
- `npm --prefix functions test` → 379/379 pass
- `node --test test/site/kiosk.test.mjs test/site/ci-local.test.mjs test/site/menu-overrides.test.mjs test/site/audit-fixes.test.mjs` → 141/141 pass
- `npm run ci -- --job=site --fast` →
  `PASS site › Secret scan (gitleaks) [local fallback]`; all 5 executed steps passed
- `npm run e2e` → order/staff/fees/nav all PASS on the ephemeral emulator
  (see PR evidence / CI; exact output in the run log)
- `node tool/local-secret-scan.mjs` and `--all` → PASS

## Owner-gated remainder (not in this PR)

1. **R-3 provision + bind** `STAFF_PIN_PEPPER` (DEPLOYMENT_STATE §8 step 4):
   `firebase functions:secrets:set STAFF_PIN_PEPPER`, then add
   `secrets: [staffPinPepper]` to `verifyStaff`/`updateStaffPin` and deploy.
   Logins backfill peppered index IDs; verify password + PIN logins after.
2. **R-4 App Check** (DEPLOYMENT_STATE §8 step 5): flip `enforceAppCheck: true`
   on the five public callables only after Console metrics show zero legitimate
   drops, then `npm run e2e:order`.
3. **SEC-02 orphan indexes**: the three live `pasugo_*` composites can be dropped
   on the next `firebase deploy --only firestore:indexes` (empty collections,
   cost ≈ 0 until then).
