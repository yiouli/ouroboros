---
name: check-command-center
description: Install, build, lint, format-check, typecheck and test the command center (command-center/ and its relay package), for the whole unit or one file. Use when asked to check, test, lint, typecheck, format or build the command center or its Slack relay, or before pushing a command-center change.
---
| Check | Command | Targeted |
| --- | --- | --- |
| lint | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter @pixie/command-center lint:oxlint` | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter @pixie/command-center exec oxlint --ignore-path .gitignore <files>` |
| format | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter @pixie/command-center lint:oxfmt` | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter @pixie/command-center exec oxfmt --ignore-path .gitignore --check <files>` |
| typecheck | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter "@pixie/command-center..." typecheck` | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter <pkg> typecheck` |
| test | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter "@pixie/command-center..." --no-bail exec vitest run --testTimeout=30000 --maxWorkers=4` | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter <pkg> exec vitest run --testTimeout=30000 <files>` |

## Where they run

The checks run in the command center's service of the repo's one environment on Pixie's hosted service, the
environment `run-command-center` launches. Each command above starts with that launch, `pixie-env up --wait 1800`,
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
`@pixie/command-center-relay`. The bundle check has no narrower form: its targeted form is the whole check.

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

## Failing on main today

- **lint**: 9 errors and about a dozen warnings, mostly in tests: `require-await` in
  `src/server/core/chat/ArchiveClicks.test.ts` and `SessionBrowser.test.ts`, `no-unsafe-assignment` in
  `SessionRunnerService.test.ts`, `unbound-method` in `SearchDialog.archived.test.tsx`, an unused parameter in
  `useIsMobile.test.tsx`, and an unused `oxlint-disable` directive in `src/server/core/search-index/SearchIndex.ts`.
- **format**: 12 files need `oxfmt`, among them `src/server/core/chat/ArchiveClicks.ts`,
  `src/server/core/events/services/fileWatcher.ts` and two migration `snapshot.json` files.
- **typecheck**: at commit 8ff7e5af, in the environment, the command center's `tsgo --noEmit` fails with 31
  errors: implicit `any` parameters in `src/web/app/projects/[projectId]/work/WorkRecordPage.tsx`, `context/AreaPage.tsx`
  and `context/ContextTab.tsx`, `Property 'context'` and `'work'` missing on the API client in `context/queries.ts`,
  a parameter property that `erasableSyntaxOnly` refuses in `src/server/core/project-pages/ProjectReader.ts`, and one
  missing prop in `MobileSidebar.tsx`. The relay package's typecheck passes.
- **bundle**: fails in the environment before it compares anything, with `fatal: not a git repository`: the
  image holds no `.git`, and the check lists the web app's inputs with `git ls-files`. On a branch it fails anyway
  until the bundle is rebuilt, which the bundles workflow does after the merge.

## Gotchas

- **CI's `command-center` job runs the lint, format, type check and tests on every pull request**, and `main`
  takes no merge until it passes. The bundles workflow (`.github/workflows/bundles.yml`) rebuilds the bundle in
  `plugins/ouroboros/command-center/` once ci passes after a merge.
- **`pnpm -r` stops at the first failing package.** The relay package's tests run before the command center's,
  so without `--no-bail` a relay failure hides whether the command center's 1,595 tests pass.
- **Under load the tests time out, not fail.** With vitest's defaults the relay's `launch.test.ts`,
  `launchFailure.test.ts` and `markStopped.test.ts` hit the 5-second timeout, and the command center's workers
  fail with `[vitest-pool]: Failed to start forks worker ... Timeout waiting for worker to respond`. The test
  command above passes `--testTimeout=30000 --maxWorkers=4` for this; a failure that goes away when the file
  runs alone is load, not the code.
- **`src/server/core/supervisor/Reports.test.ts` is flaky under load**: "names each consulted task by its
  moment, and says the work goes on" failed in the full run and in one run of the file alone, then passed alone (the file takes 60 to 85 s).
