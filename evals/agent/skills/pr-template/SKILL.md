---
name: pr-template
description: Pull request description structure (Summary, Evidence, Merge Danger) used by file-pr.
---

# PR Template

Format pull request descriptions with these three sections:

```markdown
## Summary

<1–2 sentences stating the user problem and how this change solves it.>

- <Key change 1>
- <Key change 2>

## Evidence

- Local CI gate (`npm run ci`): see `.ci-local.txt` (and feature proof under `docs/evidence/<feature>.md`).
- <For UI changes, embed published `evidence`-branch screenshots inline as `![alt](https://github.com/<owner>/<repo>/blob/evidence/docs/evidence/<file>.png?raw=true)`.>

## Merge Danger

- **Risk level:** Low / Medium / High
- **Rollback / blast radius:** <What files/routes/functions are affected and whether any production secrets, Firestore rules, or indexes are touched.>
```

## Rules

- Every UI change (`app/src/`, `app/public/`) must include an inline image (`![alt](url)`) and a `docs/evidence/` reference.
- Every backend or rules change (`functions/src/`, `firestore.rules`, `storage.rules`) must reference a `docs/evidence/` proof file.
- Never include `Co-authored-by:` trailers or AI model/tool attribution in the PR title, body, or commits.
