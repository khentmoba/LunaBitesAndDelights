# Remove PR preview-channel deploys (channel quota exhausted)

## Problem

Every PR ran `.github/workflows/firebase-hosting-pull-request.yml`, which used
`FirebaseExtended/action-hosting-deploy` with no `channelId` set, creating one
Firebase Hosting preview channel per PR (default 7-day expiry, never deleted on
merge/close). Stale `pr*` channels accumulated on site `lunabitesanddelights`
until new PRs failed with:

```
429 RESOURCE_EXHAUSTED — Couldn't create channel on
projects/379163254734/sites/lunabitesanddelights: channel quota reached.
```

Observed on PR #164 (`build_and_preview`, run 48465638833, 2026-12-10 03:38 UTC).
The app build succeeded; only preview-channel creation failed. The required
checks (`site`/`functions`/`rules`/`e2e`) passed, so merges were unaffected.

## Fix

- Deleted `.github/workflows/firebase-hosting-pull-request.yml` (47 lines).
- Live-on-merge deploy (`firebase-hosting-merge.yml`, `channelId: live`) unchanged.

## Channel cleanup (executed)

```
npx firebase-tools hosting:channel:list --project lunaexpress --site lunabitesanddelights
# before: 51 channels (1 live + 50 stale pr*)

firebase hosting:channel:delete <id> --site lunabitesanddelights --project lunaexpress --force
# 50/50 succeeded (pr111 … pr160), 0 failures

npx firebase-tools hosting:channel:list --project lunaexpress --site lunabitesanddelights
# after: only `live` remains (https://lunabitesanddelights.web.app)
```

## Validation

- `npm run ci -- --job=site` locally: all 6 executed steps passed
  (secret scan is linux-only; PR-proof step skipped without PR context).
- Committed diff vs `origin/main`: two files — the workflow deletion
  (`.github/workflows/firebase-hosting-pull-request.yml`, 47 lines) plus this
  evidence doc, nothing else.
