# Live setup E2E

This test runs the command center's setup the way a new operator would: `/ob:hello` in a clean Claude Code in their repository, with a yes to the command center, a real Slack workspace, a fresh Slack CLI login and a real user service. Setup ends with the repository set up as a project. Then `/ob:command-center` restarts the stopped service. It covers the design's acceptance checks 1, 4 and 8 (`docs/command-center/design.yaml` §16) on Linux, and grades how seamless setup was.

Run it with the project skill: ask Claude Code in this repo to "run the slack relay e2e" (`.claude/skills/slack-relay-e2e/SKILL.md`). A run is three sub-agents:

| Agent | Prompt | Does | Writes |
| --- | --- | --- | --- |
| Driver | `prompts/driver.md` | Plays the operator. It runs `/ob:hello` headless in the clean session, sends the `/slackauthticket` command in Slack through the browser, and answers only what it is asked. Then it stops the service and runs `/ob:command-center` twice | `turn-*.jsonl`, `operator-actions.md` |
| Verifier | `prompts/verifier.md` | Checks the project, opens the command center and chats with a new session there, asks the bot how the work is going, stops and restarts the service, and checks that no token is on disk or in a session | `verify.md`, `verify/` |
| Evaluator | `prompts/evaluator.md` | Grades the transcript against the design's setup part and its acceptance check 1, and compares it with the previous run | `seamlessness.md` |

## Before the first run

- **Claude Code signed in on this machine.** The clean session uses that login in place, with no user settings, plugins, hooks or MCP servers. A token from `claude setup-token` is optional: with one, the session also keeps its history out of `~/.claude` (the `clean-claude-env` skill explains how).
- **The Playwright browser signed in to the test workspace** as a member who may install apps.
- **The Slack CLI** at `~/.slack/bin/slack`. Its own login isn't used: each run logs in fresh under the run folder.
- **No other `pixie-relay` service.** `prepare.sh` refuses to replace a service that isn't a test run's, and no other command center's bot may be answering in the test workspace.
- **The workspace and channel** are set in `e2e.env`. Override them through the environment. The channel is where the driver sends the slash command.

## Files

| File | What it does |
| --- | --- |
| `prepare.sh` | Tears down the previous run (unless `--keep-previous`) and builds the command center. Then it makes a clean environment under `$E2E_RUNS_DIR/run-<time>/` with `clean-claude-env`, copies `sample-api/` in as the operator's repository, loads only this checkout's `ob` plugin (with `PIXIE_SWE_DIR` set to this checkout), and renders the prompts. It prints the run folder and points `latest` at it |
| `render.sh` | Fills a prompt's `{{NAME}}` placeholders from `run.env` and from `NAME=value` arguments |
| `teardown.sh <run>` | Removes the run's service, deletes the Slack app it created (unless `--keep-app`), and removes its Slack CLI login from the run folder without revoking it, since a revoke would sign this machine's own command center out too. The run folder stays, as the record |

Each run folder holds `bin/claude` (the clean Claude Code), `relay-state/` (the command center's state folder), `slack-config/` (the Slack CLI's login for this run), `work/sample-api/`, and `e2e/`, where everything the agents write goes. The full transcript of the session under test is in `.claude-config/projects/`.

## What a run leaves behind

The service and the app stay up after a run, so the bot can be looked at in Slack. The next `prepare.sh` tears them down, or run `teardown.sh "$(readlink -f "${E2E_RUNS_DIR:-/tmp/pixie-relay-e2e}/latest")"` yourself.

Each run creates one Slack app, named "Ouroboros <machine> (local)", which teardown deletes.
