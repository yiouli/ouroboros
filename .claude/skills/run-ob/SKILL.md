---
name: run-ob
description: Launch and drive the ob unit (the Ouroboros Claude Code plugin in plugins/ouroboros with its ob and ob-engine commands) for real, in this worktree's environment on Pixie's hosted service, through a headless Claude Code session with the plugin loaded. Use when asked to run, start, try, smoke-test or drive ob, the plugin, an ob command or one of its hooks, or to see a change to ob working in a session.
---
<!-- ob:generated from .ouroboros/profile.yaml units.ob.run; ob skills sync rewrites this block -->
| Fact | Value |
| --- | --- |
| Prerequisites | `node >=22.13 (24 used), pnpm 11 (packageManager pnpm@11.0.9, through corepack), git, pixie-env 0.2.1 or later, signed in to Pixie's hosted service, for Run` |
| Setup | `pixie-env up --wait 1800` |
| Build | `pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" ob -- pnpm install --frozen-lockfile --offline --filter @pixie/ob-cli... --filter @pixie/ouroboros-engine...` |
| Config | `CLAUDE_CODE_OAUTH_TOKEN=A Claude Code subscription token from claude setup-token, never an API key; the hosted project's secret (already stored), read by the ob service as an environment variable for its headless sessions` |
| Launch | `pixie-env up --wait 1800` |
| Ready check | `pixie-env status \| grep -q "· ob running (healthy)"` |
| Surface | `agent` |
| Driver | `bash .claude/skills/run-ob/drive.sh` |
| Sign in | `The session in the ob service signs in with the CLAUDE_CODE_OAUTH_TOKEN secret` |
<!-- ob:end generated -->

## Run (agent path)

ob has no server: it runs inside a Claude Code session. So it runs in the compose service `ob` of this worktree's
environment on Pixie's hosted service, which holds Claude Code (pinned in `packages/ob-cli/env/Dockerfile`) and the
repo at `/repo` as a one-commit git repo. The session signs in with the project's stored
`CLAUDE_CODE_OAUTH_TOKEN` secret. From the worktree root:

```bash
pixie-env up --wait 1800                    # the whole repo's environment; seconds when it is up, many minutes cold
pixie-env status | grep "· ob running"      # "· ob running (healthy)"
bash .claude/skills/run-ob/drive.sh         # about 20 s; ends "run-ob: driven; ob works in the environment's session", exit 0
```

`drive.sh` does two things in the `ob` service. First it runs the ob command as a person would in a fresh repo:
`ob profile init`, `ob profile set units.ob …` and `ob part list`, which must list the unit `ob`. Then it starts a
real `claude -p` session with `--plugin-dir /repo/plugins/ouroboros` and `--output-format stream-json
--include-hook-events`, and checks from its output that:

- the session loaded the plugin `ob` from `plugins/ouroboros` and lists its commands (7, `ob:hello` and
  `ob:build` among them);
- ob's SessionStart hook answered with `# ob practices`, and its other hooks (UserPromptSubmit, PreToolUse,
  PostToolUse, Stop) answered with success;
- the session ran `node plugins/ouroboros/bin/ob part of plugins/ouroboros/README.md`, which printed `ob`, and
  ended with `success`.

Each check prints `ok:` or `FAIL:`. The session's stream-json, redacted, is copied to
`$TMPDIR/run-ob-session.jsonl`.

The environment is shared by every unit of the repo (`compose.env.yaml` at the root). Take it down only when no
one still needs it: `pixie-env down "$(pixie-env status | awk 'NR==1{print $1}')" --wait 600`.

## Run an eval

A change to what ob tells an agent (a skill, a hook, an agent file, guidance) is tested the way a user meets it:
by an eval, a real headless Claude Code session with the plugin loaded, graded on what the agent did. An eval
target lives in `tests/ouroboros/evals/<target>/` or `tests/ouroboros/skills/<skill>/evals/<target>/`. Evals
run in the `ob` service, like every run of ob, never on this machine. From the worktree root:

```bash
pixie-env up --wait 1800                                          # rebuilds the ob image after a change
bash .claude/skills/run-ob/evals.sh start <target> --scenario <id> --samples 1 --no-teeth
bash .claude/skills/run-ob/evals.sh tail <target>                 # a finished run ends with a PASS or FAIL line
```

`start` returns at once and the run goes on in the environment. Each scenario prints a line such as
`treatment footprint/explain-code: 1/1`, and a failed one prints what its grader missed below it. The run ends
with `PASS` or `FAIL` and the path of its `results.json`; read it with `pixie-env exec <env> ob -- cat <path>`.
Run one scenario with one sample while you work, the same scenario with `--broken` in place of `--no-teeth`
once to see it can fail, and the whole target with its teeth (`start <target>` alone) before the pull request.

- `pixie-env up` replaces the `ob` service after a change, and the logs of earlier runs go with it: read a
  result before the next `pixie-env up`.
- The sessions run as the `node` user, because Claude Code refuses the evals' permission flag for root.
  `--dangerously-skip-permissions cannot be used with root/sudo privileges` means an eval was started without
  `evals.sh`.
- `Not logged in` as a sample's final message means the project's `CLAUDE_CODE_OAUTH_TOKEN` secret is missing:
  `pixie-env secret list` must name it, and only the project's owner can store one.

## Score how easy messages are to follow

`tests/ouroboros/evals/readability/run.mjs` scores messages with existing readability packages and published counts. It
compares two sets, such as before and after a change, and tells how well each score separates the messages the owner
accepted from the ones they rejected. Its header lists its options.

```bash
pixie-env up --services ob --wait 1800
bash .claude/skills/run-ob/evals.sh readability tests/ouroboros/evals/outside-reader      # the messages with a verdict
bash .claude/skills/run-ob/evals.sh put ~/before && bash .claude/skills/run-ob/evals.sh put ~/after
bash .claude/skills/run-ob/evals.sh readability /tmp/before --against /tmp/after --json /tmp/scores.json
bash .claude/skills/run-ob/evals.sh tail readability 400
```

The first run installs about 6 GB of packages in the service. After that, a run takes about 40 seconds for each
message. A message with a verdict is one more entry in `outside-reader/scenarios.json` with its `follow` field.

## Gotchas

- **`ob profile init` detects no units.** In a fresh repo it writes six project settings and `ob part list`
  prints nothing, so a driver that expects a unit from init alone fails. The driver records `units.ob` itself.
- **ob's gates and practices need a profile.** Without `.ouroboros/profile.yaml` in the session's repo, ob's hooks
  do nothing but the design guard, so the driver runs `ob profile init` before the session.
- **`--allowedTools` takes every word after it**, so the prompt goes right after `-p`.
- **`pixie-env exec` redacts anything that looks like a token** in what it prints, which can break the session's
  JSON. The checks run inside the container on its own copy and print only verdicts; the copy in `$TMPDIR` is for
  reading.
- **The `ob` image rebuilds when `plugins/ouroboros/`, `packages/ob-cli/`, `packages/ouroboros-engine/`,
  `packages/verify/` or the root workspace files change** (its `build.paths` in `compose.env.yaml`), so the rest of
  the repo inside it can be older than the worktree. A change to `packages/ob-cli/src` reaches the session only
  through the rebuilt bundles in `plugins/ouroboros/bin`, which `pnpm --filter @pixie/ob-cli bundle && pnpm --filter
  @pixie/ouroboros-engine bundle` rebuilds.
- **The service's ready check needs its own healthcheck**: the spec lists `ob` under `ready.healthy`, and without
  the `git rev-parse HEAD` healthcheck `pixie-env status` shows it only as `running`.

## Troubleshooting

- `FAIL: ob part list does not list the unit ob just set`: read `/tmp/ob-init.log` in the service
  (`pixie-env exec <env> ob -- cat /tmp/ob-init.log`).
