---
name: check-envd
description: Run envd's checks (packages/envd, packages/env-spec, packages/verify) the way CI runs them - build, typecheck, unit tests, the open-boundary check - or one package or one test file. Use when asked to test, typecheck, lint, check or verify a change to envd, pixie-env, env-spec or verify, or when CI's unit job fails.
---
| Check | Whole: a step of a CI job | One file or package: in the Pixie environment |
| --- | --- | --- |
| open-boundary | `unit` job, `The open packages reach nothing private` | `pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" envd -- node scripts/check-open-boundary.mjs` |
| typecheck | `unit` job, `Type check` | `pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" envd -- pnpm --filter <pkg> typecheck` |
| test | `unit` job, `Unit tests` | `pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" envd -- pnpm --filter <pkg> exec vitest run <files>` |
| image-api e2e | `docker-e2e` job, `Image API on the local builder` | none: CI only, since it needs Docker |

The `unit` job takes about 1.5 minutes on GitHub and stops at its first failing step. The `docker-e2e` job builds
images on Docker for about 5 minutes; on a failure it uploads envd's and the builds' logs as the
`image-api-e2e-state` artifact (`gh run download "$id" -n image-api-e2e-state`). Each one-file form runs in the
`envd` service of this worktree's environment on Pixie's hosted service.

## Whole checks: GitHub CI

Each whole check is one step of a job in `.github/workflows/ci.yml`. CI runs every job in parallel on GitHub's
runners on every pull request (drafts too), on every push to main and by hand, so a whole check loads neither this
machine nor Pixie. main's ruleset requires all four jobs (`unit`, `docker-e2e`, `ob`, `command-center`) to pass
before a merge. CI checks what is pushed, never the worktree, so commit and push first. From the worktree root:

```bash
B="$(git branch --show-current)"
git push -u origin "$B"
# A pull request for the branch starts CI on each push. Without one, start it by hand:
t="$(date -u +%FT%TZ)"; gh workflow run ci.yml --ref "$B"
until id="$(gh run list --workflow ci.yml --branch "$B" --event workflow_dispatch -L 1 --json databaseId,createdAt \
  -q ".[] | select(.createdAt >= \"$t\") | .databaseId")"; [ -n "$id" ]; do sleep 5; done   # the run shows up in 5 to 30 s
gh run watch "$id" --interval 30 --exit-status > /dev/null; echo "exit $?"   # waits for every job
gh run view "$id" --json jobs -q '.jobs[] | select(.name=="unit") | .steps[] | "\(.conclusion)  \(.name)"'
gh run view "$id" --log-failed   # the output of each failing step
```

With a pull request open, `gh pr checks --watch` waits for the same jobs and names each one's state.

## One file or package: the Pixie environment

The one-file forms run in the worktree's environment on Pixie's hosted service, in its `envd` service, whose image
(`packages/envd/env/Dockerfile`) installs the whole workspace and builds envd, env-spec and verify the way CI does.
Each one-file form above first runs the launch, `pixie-env up --services envd --wait 1800`, which takes seconds when the
environment is already up and rebuilds the `envd` image when envd's files changed, then runs the check with
`pixie-env exec <env> envd -- ...` from `/repo` in that container. The environment's lifecycle is the `run-envd`
skill's: these checks leave it up.

1. **Typecheck**: silent on success; a failure prints `src/...(line,col): error TS...` per finding. One package, `pnpm --filter @pixie/env-spec typecheck`, took about 1 s
   in the container.
2. **Open boundary**: its one-file form took about 1 s and printed
   `ok: packages/envd, packages/env-spec, packages/verify reach nothing private`; it fails with one line per finding
   when envd, env-spec or verify import or name `packages/env-cloud`, `packages/site`, Stripe or Supabase outside
   comments.
3. **One test file**: the test form above, such as

   ```bash
   pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status | awk 'NR==1{print $1}')" envd -- \
     pnpm --filter @pixie/envd exec vitest run test/account-stack.test.ts
   # Test Files  1 passed (1)   Tests  30 passed (30)   about 17 s
   ```

   `<files>` are relative to the package, as vitest runs from `/repo/packages/<pkg>`.

CI's `Unit tests` step runs three suites in turn: env-spec, verify, then envd, whose suite skips `test/e2e/` and
`test/acceptance/`. Each package ends with `Test Files  N failed | M passed`.

Every job of CI passed on main on 2026-12-14 (runs 49336608555 and 49338094446), so a red CI job is your change, or a flaky test the job's log names.

## Gotchas

- **The `docker-e2e` job's IMG-12 test is flaky**: "with envd killed mid-build, the builds go on; the restarted
  envd reattaches …" failed after 2 minutes in one of two runs of the same commit on 2026-12-14
  (`expect([da.startedAt! < killedAt, db.startedAt! < killedAt])` got `false`). When it is the job's only failure,
  start CI again before you blame your change.
- **The container runs the image's copy of the repo**, not the worktree: an edit reaches the checks only through
  the launch at the start of each command, which rebuilds the `envd` image when a file in its build paths
  (`x-env.build.envd.paths` in `compose.env.yaml`) changed. Run the whole command, launch included, after an edit.
- **The image holds the programs envd's tests start**: `cfn-lint` and `cfn-guard` (without them
  `account-stack.test.ts` skips four tests), `python3` (that file's Lambda tests fail without it), `zip`, `unzip`,
  `openssl` and `ffmpeg` (without it verify's `media-checks.test.ts` skips its clip and screenshot suites). A test
  that skips or fails with `ENOENT` for a program means the image lost it: add it to the Dockerfile.
- **`test/gateway-wake.test.ts` sets its own 30 s timeout**. On a loaded machine both its tests timed out (`Test
  timed out in 30000ms`); treat that failure as load, not a regression, unless it also fails on CI.
- **`bundle.mjs --check` fails after an edit to envd's sources** until `pnpm --filter @pixie/envd bundle` rewrites
  `plugins/ouroboros/bin/{envd,pixie-env,pixie-env-hook}`. Don't commit the rebuilt bundles: the bundles workflow (`.github/workflows/bundles.yml`)
  rebuilds and commits them to `main` after the merge.
