# Agent Guidelines — Luna Bites & Delights

## Docs

- [PRODUCT.md](PRODUCT.md) — product scope, menu/pricing rules, brand copy.
- [DESIGN.md](DESIGN.md) — visual tokens and "Pink Order Pad" component specs.
- [CODING_STANDARDS.md](CODING_STANDARDS.md) — backend, frontend, and test judgment calls.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — local emulator, screenshots, E2E.
- [docs/DEPLOYMENT_STATE.md](docs/DEPLOYMENT_STATE.md) — production secrets, IAM, App Check, rules drift.

## Work

- UI in `app/`: use `$impeccable`, follow `PRODUCT.md`/`DESIGN.md`, and verify in the rendered app at 320/390, 768, and 1440px.
- Proof: UI changes need screenshots published to the `evidence` branch (`tool/publish_evidence.mjs`) and embedded inline in the PR; backend/tooling changes need `docs/evidence/<name>.md`. Validate the PR body with `node tool/check_pr_proof.mjs --body-file <file>`.
- Branch and PR: never push to `main`, run `firebase deploy`, or edit `firestore.rules` without explicit instruction. Work on a branch, run `npm run ci`, and open a PR via `$file-pr`. Merge only on `full send` (`$full-send`).
