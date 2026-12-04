# Agent Guidelines — Luna Bites & Delights

## Docs

- [PRODUCT.md](PRODUCT.md) — Product scope, menu & pricing rules, operating context, and brand copy (Facebook source of truth: https://www.facebook.com/p/Luna-Bites-Delights-100090686762896/).
- [DESIGN.md](DESIGN.md) — Visual tokens, typography, and "Pink Order Pad" component specs.
- [CODING_STANDARDS.md](CODING_STANDARDS.md) — Non-lintable backend, frontend, and test judgment calls.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Local emulator build, static screenshots, and emulator-backed E2E scripts (`npm run e2e:staff`, `npm run e2e:order`).
- [docs/DEPLOYMENT_STATE.md](docs/DEPLOYMENT_STATE.md) — Live production secrets, IAM, App Check, and `firestore.rules` drift state.

## UI Work

- Always use `$impeccable` for UI work in `app/` (layout, styling, copy, motion, accessibility, responsive behavior). Follow `PRODUCT.md`, `DESIGN.md`, and the matching surface brief, and verify in the rendered app at supported viewports before handoff.

## Proof & Evidence (MANDATORY)

- **UI changes:** Capture screenshots at supported viewports (320/390px, 768px, 1440px), publish to the `evidence` branch with `node tool/publish_evidence.mjs <files>`, and embed the printed `![alt](url)` images inline in the PR Evidence section. Compare before/after with `node tool/png_diff.mjs`.
- **Backend / API changes:** Commit concrete end-to-end validation evidence in `docs/evidence/<feature-name>.md`.
- Validate the PR body locally with `node tool/check_pr_proof.mjs --body-file <file>` before opening a PR.

## Branching & Deployment

- **Never push directly to `main`** (triggers production deploy) and **never run `firebase deploy`** or edit `firestore.rules` without explicit user instruction (see `docs/DEPLOYMENT_STATE.md`).
- Work on a feature/fix branch and open a PR against `main` via `$file-pr`. Leave merging to the user unless they say "full send" (`$full-send`).
- Run `npm run ci` before opening a PR (`--job=site` for fast iteration, `--verbose` for full output).
