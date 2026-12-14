---
name: check-ob
description: Build, typecheck, test and bundle-check the ob unit (the Ouroboros Claude Code plugin in plugins/ouroboros, the ob command in packages/ob-cli and ob-engine in packages/ouroboros-engine). Use when asked to test, typecheck, lint, check or rebuild ob, ob-cli, ob-engine or the plugin's bundles, to run one ob test file, or before pushing a change to them.
---
| Check | Whole: a step of CI's `ob` job | One file or package: in the Pixie environment |
| --- | --- | --- |
| typecheck | `Type check` | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" ob -- pnpm --filter <pkg> typecheck` |
| test | `Unit tests` | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" ob -- pnpm --filter <pkg> exec vitest run <files>` |
| bundle | `The bundles build and run standalone` | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" ob -- pnpm --filter <pkg> bundle:check` |
| harness | `The plugin's lint, validation and hermetic suites` (`tests/ouroboros/run-all.sh`) | none: CI only |

The `ob` job takes about 2 minutes on GitHub and runs every step even after one fails. Each one-file form runs in
the `ob` service of this worktree's environment on Pixie's hosted service, in seconds once the environment is up.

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
gh run view "$id" --json jobs -q '.jobs[] | select(.name=="ob") | .steps[] | "\(.conclusion)  \(.name)"'
gh run view "$id" --log-failed   # the output of each failing step
```

With a pull request open, `gh pr checks --watch` waits for the same jobs and names each one's state.

## One file or package: the Pixie environment

The one-file forms run in this worktree's environment on Pixie's hosted service, in its compose service `ob`, the one
the run-ob skill launches. The `ob`
image holds the repo at `/repo` with pnpm and both packages' dependencies installed
(`packages/ob-cli/env/Dockerfile`), so nothing is installed or built on this machine. Each one-file form above starts
with the launch, `pixie-env up --wait 1800`, which takes about 7 s when the environment is already up and current,
and many minutes when the `ob` image has to rebuild. Run them from the worktree root:

1. Typecheck: one package's form takes about 2 s and prints only
   `$ tsc -p tsconfig.json --noEmit` when it passes.
2. Tests: each package ends with `Test Files … passed` and a `Tests … passed` line. One file, with its path relative to the
   package: `<launch> && pixie-env exec <env> ob -- pnpm --filter @pixie/ob-cli exec vitest run test/parts.test.ts`
   (11 tests in 4 s), or `--filter @pixie/ouroboros-engine … test/rows.test.ts` (14 tests in 2 s).
3. Bundle check: about 3 s for each package. It rebuilds `plugins/ouroboros/bin/ob` and
   `bin/ob-engine` into a temp file, fails with `… is stale or missing` when they differ from what is committed,
   then runs the committed bundle from a folder with no `node_modules`. It passes with
   `bundle up to date and runs standalone (602 KiB)` for ob-cli and `bundle up to date; runs standalone (800 KiB)`
   for the engine.

`<env>` is the first word of `pixie-env status`'s first line, as the commands above find it.

A change to `packages/ob-cli/src` or `packages/ouroboros-engine/src` reaches the plugin only through the bundles,
which the bundles workflow (`.github/workflows/bundles.yml`) rebuilds and commits to `main` after the merge:
don't commit `plugins/ouroboros/bin/` with the change. On a branch the bundle check fails until the bundles are
rebuilt, so run it after the run-ob skill's Build command, to see the bundles still build and run standalone.

## On main today

Every job of CI passed on main on 2026-12-14 (runs 49336608555 and 49338094446), so a red CI job is your change, or a flaky test the job's log names.

## Not checks

- ob's graded evals (`tests/ouroboros/evals.sh`) start real Claude Code sessions with the plugin loaded, so they
  run ob. They are how a change to what ob tells an agent is tested on the running unit, and the run-ob skill
  says how to run one, in the hosted environment.

## Gotchas

- **The `ob` image rebuilds only for the files its `build.paths` in `compose.env.yaml` name**: the root
  `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` and `tsconfig.base.json`, `plugins/ouroboros`,
  `packages/ob-cli`, `packages/ouroboros-engine` and `packages/verify`. The checks run on the image's copy of the
  repo, so a change to any other file the checks read does not reach them.
- **`pixie-env status` can say `ready (behind)`** while the `ob` service runs the current image; the launch then
  finishes in seconds and changes nothing.
- **A Build rewrites the committed bundles and `bin/grammars/`** with the `node_modules` paths of where it ran.
  Don't commit a rebuild that only moves those paths: `git checkout plugins/ouroboros/bin/`.
- **ob-cli's tests point `claude` and `ob` at nothing** (`OB_CLAUDE_BIN=/nonexistent/claude`), and `gh`, `curl`,
  `systemctl`, `launchctl` and `pixie-env` are stand-ins the tests put on `PATH`, so no test starts a real session
  or reaches GitHub.

## Troubleshooting

- `No test files found, exiting with code 1`, with a `filter:` line: the targeted test path does not exist. Give it
  relative to the package, such as `test/parts.test.ts`, never from the repo root.
- `plugins/ouroboros/bin/ob is stale or missing. Run pnpm --filter @pixie/ob-cli bundle to rebuild it.`: the source
  changed and the bundles workflow has not rebuilt it yet (expected on a branch), or, on this machine, only the
  `node_modules` path in the bundles' comments differs.
- `ENOENT … lstat '<worktree>/.ouroboros'` from `test/context/repo.test.ts`: the repo has no project profile.
