---
name: check-command-center
description: Install, build, lint, format-check, typecheck and test the command center (command-center/ and its relay package), for the whole unit or one file. Use when asked to check, test, lint, typecheck, format or build the command center or its Slack relay, or before pushing a command-center change.
---
| Check | Whole: a step of CI's `command-center` job | One file or package: in the Pixie environment |
| --- | --- | --- |
| lint | `Lint` | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter @pixie/command-center exec oxlint --ignore-path .gitignore <files>` |
| format | `Format` | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter @pixie/command-center exec oxfmt --ignore-path .gitignore --check <files>` |
| typecheck | `Type check` | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter <pkg> typecheck` |
| test | `Unit tests` | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter <pkg> exec vitest run --testTimeout=30000 <files>` |

The `command-center` job builds the relay package first (step `Build, the relay package first`), then runs the four
checks, each even after another fails. It takes about 1.5 minutes on GitHub. Each one-file form runs in the
`command-center` service of this worktree's environment on Pixie's hosted service, in 1 to 4 s once it is up.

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
gh run view "$id" --json jobs -q '.jobs[] | select(.name=="command-center") | .steps[] | "\(.conclusion)  \(.name)"'
gh run view "$id" --log-failed   # the output of each failing step
```

With a pull request open, `gh pr checks --watch` waits for the same jobs and names each one's state.

## One file or package: the Pixie environment

The one-file forms run in the command center's service of the repo's one environment on Pixie's hosted service, the
environment `run-command-center` launches. Each one-file form above starts with that launch, `pixie-env up --wait 1800`,
which finds the environment already up and changes nothing, then runs the check with `pixie-env exec` in the
`command-center` service. The environment stays up afterwards, as `run-command-center` leaves it; take it down only
as that skill says.

The image (`command-center/env/Dockerfile`) already holds the install and the build: it runs
`pnpm install --frozen-lockfile --filter "@pixie/command-center..."`, as CI does, then
`pnpm --filter "@pixie/command-center..." build`, which builds the relay package (`command-center/relay`) the
command center imports. Inside the service, commands run as root in `/repo/command-center`.

## Running them

From the worktree root, with the environment up, each targeted form takes 1 to 4 s. `<files>` are paths inside the
package, such as `src/server/hono/routes/authRoutes.ts`, and `<pkg>` is `@pixie/command-center` or
`@pixie/command-center-relay`. The bundle check runs only in CI's `ob` job, which builds every bundle.

```bash
E="$(pixie-env status | awk 'NR==1{print $1}')"
pixie-env exec "$E" command-center -- pnpm --filter @pixie/command-center exec oxlint --ignore-path .gitignore src/server/hono/routes/authRoutes.ts   # "Found 0 warnings and 0 errors."
pixie-env exec "$E" command-center -- pnpm --filter @pixie/command-center exec oxfmt --ignore-path .gitignore --check src/server/hono/routes/authRoutes.ts   # "All matched files use the correct format."
pixie-env exec "$E" command-center -- pnpm --filter @pixie/command-center-relay typecheck   # tsc, exit 0
pixie-env exec "$E" command-center -- pnpm --filter @pixie/command-center exec vitest run --testTimeout=30000 src/server/core/project/functions/matchProject.test.ts   # "Tests 6 passed"
```

The package's own `CLAUDE.md` also asks for `pnpm gatecheck check` (the same four checks on the diff against
`main`, with `oxlint --fix` and `oxfmt` writing fixes) and `./scripts/lingui-check.sh`, both run inside
`command-center/`. Both write files, so run them only in your own worktree.

## What a failure looks like

- **A finding in the code**: oxlint prints `path:line:col: error <plugin>(<rule>): ...` and pnpm ends with
  `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL ... lint:oxlint`; oxfmt lists the files and `Format issues found in above N
  files`; vitest prints `FAIL <file> > <test name>` and `Tests  N failed | M passed`.
- **A broken setup**: `Command "oxlint" not found` or `Cannot find module '@pixie/command-center-relay'` means the
  image's install or relay build is missing; `pixie-env up --wait 1800` from the worktree rebuilds the service
  when its files changed.
- **The control plane unreachable**: `internal: the control plane at https://... is unreachable: read ECONNRESET`
  (or `ECONNREFUSED`) from any `pixie-env` command is the hosted service, not the check. It came back within
  three minutes; run the check again once `pixie-env ls` answers.

## On main today

Every job of CI passed on main on 2026-12-14 (runs 49336608555 and 49338094446), so a red CI job is your change, or a flaky test the job's log names.

## Gotchas

- **`pnpm -r` stops at the first failing package.** The relay package's tests run before the command center's,
  so without `--no-bail` a relay failure hides whether the command center's 1,595 tests pass.
- **Under load the tests time out, not fail.** With vitest's defaults the relay's `launch.test.ts`,
  `launchFailure.test.ts` and `markStopped.test.ts` hit the 5-second timeout, and the command center's workers
  fail with `[vitest-pool]: Failed to start forks worker ... Timeout waiting for worker to respond`. The test
  command above passes `--testTimeout=30000 --maxWorkers=4` for this; a failure that goes away when the file
  runs alone is load, not the code.
- **`src/server/core/supervisor/Reports.test.ts` is flaky under load**: "names each consulted task by its
  moment, and says the work goes on" failed in the full run and in one run of the file alone, then passed alone (the file takes 60 to 85 s).
