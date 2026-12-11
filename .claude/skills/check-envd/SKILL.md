---
name: check-envd
description: Run envd's checks (packages/envd, packages/env-spec, packages/verify) the way CI runs them - build, typecheck, unit tests, the open-boundary check - or one package or one test file. Use when asked to test, typecheck, lint, check or verify a change to envd, pixie-env, env-spec or verify, or when CI's unit job fails.
---
| Check | Command | Targeted |
| --- | --- | --- |
| typecheck | `pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" envd -- pnpm --filter "@pixie/envd..." typecheck` | `pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" envd -- pnpm --filter <pkg> typecheck` |
| test | `pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" envd -- pnpm --filter "@pixie/envd..." test` | `pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" envd -- pnpm --filter <pkg> exec vitest run <files>` |
| open-boundary | `pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" envd -- sh -c 'node --test scripts/check-open-boundary.test.mjs && node scripts/check-open-boundary.mjs'` | `pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" envd -- node scripts/check-open-boundary.mjs` |

## Run (agent path)

envd's checks run in the worktree's environment on Pixie's hosted service, in its `envd` service, whose image
(`packages/envd/env/Dockerfile`) installs the whole workspace and builds envd, env-spec and verify the way CI does.
Each command in the header above first runs the launch, `pixie-env up --services envd --wait 1800`, which takes seconds when the
environment is already up and rebuilds the `envd` image when envd's files changed, then runs the check with
`pixie-env exec <env> envd -- ...` from `/repo` in that container. The environment's lifecycle is the `run-envd`
skill's: these checks leave it up.

1. **Typecheck**: the typecheck command above. Silent on success; a failure prints `src/...(line,col): error
   TS...` per finding. The targeted form on one package, `pnpm --filter @pixie/env-spec typecheck`, took about 1 s
   in the container.
2. **Unit tests**: the test command above. It runs three suites in turn: env-spec, verify, then envd. envd's suite
   runs vitest, skipping `test/e2e/` and `test/acceptance/`. The end prints `Test Files  N failed | M passed` for each package.
3. **Open boundary**: the open-boundary command above. Its targeted form took about 1 s and printed
   `ok: packages/envd, packages/env-spec, packages/verify reach nothing private`; it fails with one line per finding
   when envd, env-spec or verify import or name `packages/env-cloud`, `packages/site`, Stripe or Supabase outside
   comments.
4. **One test file**: the targeted test form above, such as

   ```bash
   pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status | awk 'NR==1{print $1}')" envd -- \
     pnpm --filter @pixie/envd exec vitest run test/account-stack.test.ts
   # Test Files  1 passed (1)   Tests  30 passed (30)   about 17 s
   ```

   `<files>` are relative to the package, as vitest runs from `/repo/packages/<pkg>`.

CI also runs a `docker-e2e` job (`PIXIE_ENV_E2E_DOCKER=1 pnpm --filter @pixie/envd exec vitest run
--no-file-parallelism test/e2e/image-api.e2e.test.ts`), which builds images on Docker for up to 30 minutes. It is a
CI-only check, by the team's choice: the environment's `envd` container has no Docker, so leave it to CI.

## Gotchas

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
