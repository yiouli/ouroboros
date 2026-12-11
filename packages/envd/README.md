# @pixie/envd

A per-machine daemon that gives coding agents a full-stack environment per worktree, on local Docker, or on one EC2 VM per environment through Pixie's hosted service, so they can run and verify their changes. Agents use it through MCP tools and the `pixie-env` CLI.

- Design: [docs/environments/review.md](../../docs/environments/review.md), from [design.yaml](../../docs/environments/design.yaml)
- Decisions: [the design's footnotes in design.yaml](../../docs/environments/design.yaml), [the phase 1 log](../../docs/environments/work/archive/phase-1/log.md) and [the decision records](../../docs/environments/decisions/)

Status: M7 (phase 1 feature-complete; acceptance on real infrastructure pending). The control plane, executor, IPC, CLI, daemon, the `local-compose` runtime, the gateway on `127.0.0.1:7480`, the MCP endpoint every agent session shares (`127.0.0.1:7481`), Claude Code hooks, the `migrate` and `pg-template` data providers, `env_sql` and project plugins, the `ec2` runtime (one VM per env over SSH-over-SSM, with the reaper), and verification (`verify_run` with evidence bundles, gate approval and commit statuses) are in place., plus `pixie-env run --ephemeral` for scheduled suites, and service units.

## Hook it into Claude Code

```sh
pixie-env mcp-config > /tmp/pixie.json   # an .mcp.json entry and hook settings with a scoped token
```

Merge `mcpServers` into the project's `.mcp.json` and `hooks` into `.claude/settings.json`, and copy `skills/pixie-env/` into `.claude/skills/`.

For a short-lived session, such as one chat thread, add `--ephemeral`: the token's principal then lives as long as the session, and its SessionEnd hook puts that principal's environments to sleep. A developer's own sessions leave it off, so their environments outlive each session.

## Layout

| Path | What it is |
| --- | --- |
| `src/protocol/` | The seam, exported as `@pixie/envd/protocol`: job types (I4), live operations (I5), IPC messages and client (I2), token scopes, redaction |
| `src/control/` | The control plane: SQLite `store`, the pure `decide()` state machine in `reconcile`, the `controller` (also the in-process `JobSource`), `api`, `ttl`, `audit`, `metering` |
| `src/agent/` | The executor: job runner, `steps/`, the `compose-on-host` builder, git `source` fingerprints, secret resolution, the gateway probe |
| `src/runtime/` | The runtime interface (I6), `compose-stack.ts` (stack logic shared by every compose-on-a-host runtime), `local/local-host.ts`, and `ec2/` (the `Ec2Api` seam, the host, SSH over SSM, the VM bootstrap) |
| `src/control/reaper.ts` | The reaper's pure decisions: orphans, long sleepers, protect globs and `Keep` |
| `src/gateway/` | The built-in gateway and Exposer (I9): Host routing, websocket upgrades, rebinding protection, sleeping pages, activity |
| `examples/hello-stack/` | The Docker E2E fixture: SSR on musl, API on glibc, Postgres, a one-shot migrate, and a signed-in Playwright scenario |
| `examples/profiles/hello/` | Its operator side: a `pg-template` variant of the spec |
| `src/data/types.ts`, `src/plugins/api.ts` | Data-provider (I8) and plugin-hook (I10) interfaces; `plugins/api.ts` is exported as `@pixie/envd/plugin` |
| `src/mcp/`, `src/hooks/`, `skills/pixie-env/` | The agent surface: MCP tools (I1), Claude Code hooks, the skill |
| `src/data/` | `migrate` and `pg-template` data providers (I8) |
| `src/agent/steps/verify.ts`, `src/agent/verify-target.ts` | The verify step: `@pixie/verify` against the env, with Playwright isolated in a container that shares the edge's network namespace |
| `src/plugins/loader.ts` | Loads and hot-reloads each project's `plugin.ts` from `~/.pixie-env/projects/<p>/` |
| `src/daemon.ts`, `src/server.ts`, `src/cli.ts`, `src/bin/` | `envd`, `pixie-env`, `pixie-env-hook` (the agent tools are served by `envd` itself, at its MCP endpoint) |

`test/boundaries.test.ts` enforces ADR 0004: `control/` imports only `protocol/` and `@pixie/env-spec`, and `agent/`, `runtime/` and `data/` never import `control/`.

## Run

```sh
pixie-env install-service  # systemd user unit or launchd agent (service/), or run envd directly:
envd                       # state in ~/.pixie-env (PIXIE_ENV_HOME overrides); writes cli.token on first start
pixie-env up --wait 600    # from inside a worktree
pixie-env status
pixie-env token mint --principal relay:s1 --envs own --verbs agent --ttl 8
pixie-env run --ephemeral --name nightly-e2e -- pnpm e2e   # scheduled suites; always tears down
```

A large stack: `examples/large-stack/` is a 15-service reference stack (RabbitMQ, OpenSearch, ClickHouse, Postgres, LocalStack, a websocket service and eight services of its own). It is too big for a laptop; run it on Pixie's hosted service.

## Tests

`pnpm --filter @pixie/envd test`. `test/fakes.ts` holds `FakeRuntime` (scriptable failures, held calls, markers), `FakeClock`, `FakeGit` (an in-memory workspace), `FakePlugins` and `FakeExposer`, plus `harness()`, which wires the real controller, executor, builder and API around them on an in-memory SQLite store. `test/source.test.ts` runs against real temporary git repositories. `test/e2e/docker.e2e.test.ts` runs the real daemon against Docker when `PIXIE_ENV_E2E_DOCKER=1` is set (`PIXIE_ENV_E2E_PLAYWRIGHT_IMAGE` overrides the Playwright image). The acceptance checks of design §16 live in `test/acceptance/`, one `check-<n>.test.ts` each. Checks 7 to 13, 22 and 23 run the large stack through a staging deployment of Pixie's hosted service, with `PIXIE_ENV_E2E_BYOC=1`; checks 19 and 20 run Claude Code sessions on local Docker. Run one with `pnpm --filter @pixie/envd test:acceptance -- --check 7`, or several, such as `7-13`. A live run's daemons are gone once it ends, so no reaper comes back for what it left: `pnpm --filter @pixie/envd sweep:aws -- --region <r>` lists the instances, data volumes and ECR repositories of test and audit machine ids (`e2e-`, `img-e2e-`, `acceptance-`, `audit-`) older than an hour, and `--yes` removes them. It never touches this machine's own machine id.
