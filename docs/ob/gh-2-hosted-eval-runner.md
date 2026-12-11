# One hosted runner for the evals, and hello-build on it (GH-2)

## What changes

The evals that run on Pixie's hosted envd service share one runner, `tests/ouroboros/hosted/run.mjs`. Before this
change, hello-bench (`hello-bench/run.mjs`) and build-bench (`build-bench/run-hosted.mjs`) each had a near copy of
it, and hello-build ran on the machine that started it. Both old runners are deleted.

```
node tests/ouroboros/hosted/run.mjs <eval> [--case <id>]... [--envs a,b] [--parallel N] [--poll-sec 60] [--out <dir>] [--no-clean]
                                           [any other option, passed to every case's driver]
```

## What an eval gives the runner

An eval is a folder `tests/ouroboros/<eval>/` with:

- `cases.json`, an array of cases, each with an `id`;
- `hosted/driver.mjs`, run as `node tests/ouroboros/<eval>/hosted/driver.mjs --case <id> <passed options>` from
  `/repo` in the `ob` service. It writes `/work/<id>/status.json` as it goes and `/work/<id>/out.tgz`, holding
  `out/result.json`, when it finishes. `hosted/case.mjs`'s `hostedCase` gives a driver those files;
- optionally `hosted/setup.sh`, run once per container, detached and polled. A run that finds it already passed or
  still running waits for it instead of starting it again.

## What the runner does

1. `pixie-env up` for each environment. The `ob` image's build paths include `tests/ouroboros/**`, so the rebuilt
   image carries this worktree's evals at `/repo`, and nothing is uploaded file by file any more.
2. Unless `--no-clean`, it stops every driver and `claude -p` session left in the service.
3. It runs the eval's `hosted/setup.sh`, then brings Claude Code to the version this machine runs.
4. It starts the drivers, at most `--parallel` at a time, and polls their status. A driver with no process and no
   finished status counts as lost. This replaces hello-bench's guess from its time limit, since the runner no
   longer knows each eval's limits.
5. It copies each finished case's `out.tgz` out in hex chunks checked by sha256, because `pixie-env exec` redacts
   what looks like a secret. Results land in `~/.cache/ob-<eval>/runs/<time>/<id>/`, with `summary.json` beside them.

## What moved into the evals

- build-bench's per-case proxy port and PR-band limits were runner arguments. The driver now works them out: the
  port is 18000 plus the case's place in `cases.json`, and the limits come from `lib/limits.mjs` unless an option
  overrides them. Its 8-vCPU check moved into its `setup.sh`, and the setup's Claude Code pin went, since the
  runner sets the version.
- hello-bench's curl and procps install moved into its own `hosted/setup.sh`.

## hello-build in the hosted environment

hello-build moves from `tests/ouroboros/e2e/` to `tests/ouroboros/hello-build/` and leaves `e2e/run.sh`, so no way
to run it on this machine remains. Its driver does what the local suite did, in `/work/<id>`: it resets the private
copy, then runs /ob:hello and /ob:build with `e2e/session.mjs`. It records each check in `result.json`, with the
host it ran on.

- **GitHub.** The `ob` image's `gh` is the evals' fake, and the other evals rely on it. hello-build's `setup.sh`
  installs the real `gh` into `/opt/gh/bin`, and only hello-build's driver puts that folder first on `PATH`, so
  the driver and both sessions get it. They sign in with the project's existing `GH_SCRATCH_TOKEN` secret, which
  `compose.env.yaml` now also passes to the `ob` service. git pushes through `gh auth git-credential`, set in the
  environment with `GIT_CONFIG_*`, along with a commit identity.
- **Claude Code sign-in.** `e2e/session.mjs` used to drop every `CLAUDE_CODE_*` variable. It now keeps
  `CLAUDE_CODE_OAUTH_TOKEN`, which is how the hosted service signs sessions in.
- **Where heavy work runs.** The `ob` service is the engineer's machine here, so the case answers "On this machine".
- **Browser.** `setup.sh` installs Google Chrome with the Playwright version `@playwright/mcp@0.0.83` uses, so ob's
  test browser can prove the page change.

## Not in this change

The screenshot missing from /ob:build's Proof section is ticket #4 (draft PR #5). hello-build still checks for a
picture and reports that check, but this change does not need it to pass.
