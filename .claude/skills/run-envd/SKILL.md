---
name: run-envd
description: Launch envd built from this checkout in the worktree's environment on Pixie's hosted service and drive it - its pixie-env CLI, gateway, spec lint, MCP endpoint and token minting - with the committed driver. Use when asked to run, start, try, smoke-test or drive envd or pixie-env after a change to packages/envd, env-spec or verify.
---
<!-- ob:generated from .ouroboros/profile.yaml units.envd.run; ob skills sync rewrites this block -->
| Fact | Value |
| --- | --- |
| Prerequisites | `node >=22.13, pnpm 11 through corepack (corepack enable), Docker, for the local-compose runtime and the Docker e2e suite` |
| Setup | `pixie-env up --services envd --wait 1800` |
| Build | `pixie-env up --services envd --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" envd -- pnpm --filter "@pixie/envd..." build` |
| Config | `PIXIE_ENV_HOME=envd's state directory (cli.token, mcp.token, envd.sock, env.db, envd.log, config.yaml); /var/lib/envd in the environment's image, ~/.pixie-env by default, PIXIE_ENV_LOG_LEVEL=log level, info by default, config.yaml=optional, in the state directory: gateway.port (7480), mcp.port (7481), projects, and the hosted block; the environment's envd runs without one, PIXIE_ENV_TOKEN=overrides the token pixie-env reads from cli.token` |
| Launch | `pixie-env up --services envd --wait 1800` |
| Ready check | `pixie-env status \| grep -q '· envd running (healthy)'` |
| Surface | `cli` |
| Driver | `bash .claude/skills/run-envd/drive.sh` |
| Sign in | `none: pixie-env inside the envd container uses the admin token envd writes to $PIXIE_ENV_HOME/cli.token at start, and the MCP step uses the headers pixie-env mcp-headers gives` |
| Seed | `none: the lint step copies examples/hello-stack into a temporary git repo inside the container` |
<!-- ob:end generated -->

## Run (agent path)

envd runs as the `envd` service of the repo's one spec, `compose.env.yaml` at the worktree root, in the
worktree's environment on Pixie's hosted service, beside the other units' services. Its image
(`packages/envd/env/Dockerfile`) installs and builds envd, env-spec and verify the way CI does and starts the
daemon. From the worktree root:

```bash
pixie-env up --services envd --wait 1800                     # the Launch above; seconds when already up, minutes when an image rebuilds
bash .claude/skills/run-envd/drive.sh        # about 2 s; ends "run-envd: driven (version, ls, gateway, lint, mcp, token)", exit 0
```

`drive.sh` runs `inside.sh` in the envd container through `pixie-env exec`, and checks, in order:

1. `pixie-env --version` matches `packages/envd/package.json`;
2. `pixie-env ls` gets an answer from the daemon over its socket (`no envs`);
3. the gateway on `127.0.0.1:7480` answers an unknown host with its own 404, `pixie gateway: no environment serves`;
4. `pixie-env lint` passes `examples/hello-stack` (`0 errors`) and refuses a spec exposing a service it doesn't have;
5. the MCP endpoint on `127.0.0.1:7481/mcp`, with the headers `pixie-env mcp-headers` gives, lists the agent tools
   (`env_up`, `env_status`, `env_logs`, `env_exec`, `verify_run`; 15 in all), through `mcp-check.mjs`;
6. `pixie-env token mint` makes a scoped token and `pixie-env audit` records the call.

Each step prints `ok <step> ...` or stops with `FAIL <step>: <why>`; the whole output is also in
`$TMPDIR/run-envd/drive.log`.

Stop: the environment is shared by every unit in the spec, so take it down only when no one else needs it:
`pixie-env down "$(pixie-env status | awk 'NR==1{print $1}')" --wait 600`.

## Gotchas

- **The daemon listens only on its container's loopback** (gateway 7480, MCP 7481), and the service exposes no
  route: drive it through `pixie-env exec <env> envd -- ...`, never through a URL from this machine.
- **The container has no Docker**, so this envd brings no environment of its own up: `env_up` inside it would fail.
  The driver covers what runs without Docker; bringing a stack up is what the docker-e2e suite (see check-envd)
  covers.
- **`pixie-env exec` redacts anything that looks like a token in what it prints**, so `mcp-check.mjs` reads the
  `mcp-headers` JSON inside the container and prints only the tool count.
- **The driver sends its steps as arguments** (`bash -c "<inside.sh>" inside "<mcp-check.mjs>"`), so changing
  them needs no image rebuild; changing envd's sources does, through `pixie-env up`.
- **`pixie-env up` sends the whole worktree, untracked files included**: when another session deletes or moves a
  file while the up reads the tree, the up fails with `git add failed: fatal: unable to stat '<file>'` (seen in
  `~/.pixie-env/envd.log` while several agents edited this worktree). Run the up again.
- **`--services envd` starts only envd.** An environment brought up without it, or by another unit's skill with
  another list, moves to a new generation on the next launch here; services an earlier, wider up started keep
  running, and readiness waits only on envd. A pixie-env or hosted service from before the flag ignores it and
  starts every service.
