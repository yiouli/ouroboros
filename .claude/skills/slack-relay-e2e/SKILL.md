---
name: slack-relay-e2e
description: Run the command center's live setup end-to-end test — a clean Claude Code (no user customization, only the ob plugin) runs /ob:hello and sets up the command center and its repository as a project against real Slack, then /ob:command-center restarts it, a driver sub-agent plays the operator, a verifier sub-agent checks a session's dive in Slack through the browser, and an evaluator sub-agent grades how seamless setup was. Use when asked to run, re-run or verify the command center's live e2e or the Slack relay e2e, or after changing the setup commands, /ob:hello's command center step, /ob:command-center or the launch path.
---

# Command center setup E2E

The scripts and prompt templates are in `command-center/relay/e2e/` (`E` below). Read `E/README.md` once for what each piece does. Every run gets its own folder; refer to it as `$T`.

## 1. Prepare

```bash
T=$(command-center/relay/e2e/prepare.sh)
```

It tears down the previous run, which deletes that run's Slack app, then builds a new run. If it exits:

- **2:** another `pixie-relay` service is installed. Ask the user before touching it.
- **anything else:** report its output and stop.

## 2. Drive setup

Start a `general-purpose` sub-agent in the foreground, with the contents of `$T/e2e/prompts/driver.md` as its prompt. It returns when setup is running and `/ob:command-center` has run, or setup is blocked or out of turns. If setup didn't reach running, skip to step 4 with only the evaluator, then report.

## 3. Verify in Slack, and grade (in parallel)

Get the bot from the command line, not from the driver's prose:

```bash
. "$T/e2e/run.env"
PIXIE_RELAY_STATE_DIR=$PIXIE_RELAY_STATE_DIR SLACK_CONFIG_DIR=$SLACK_CONFIG_DIR $RELAY setup verify --json
command-center/relay/e2e/render.sh command-center/relay/e2e/prompts/verifier.md "$T" \
  BOT_HANDLE=<bot_handle> APP_ID=<app_id> VIEWER_URL=<viewer.url> > "$T/e2e/prompts/verifier.md"
```

Start two `general-purpose` sub-agents in the background, in one message:

- the **verifier**, with `$T/e2e/prompts/verifier.md`;
- the **evaluator**, with `$T/e2e/prompts/evaluator.md`.

Both use the Playwright browser only in the verifier, so they don't conflict. Wait for both notifications.

## 4. Report

Write `$T/e2e/summary.md` with the outcome, the operator action count, the evaluator's grade, the verifier's table, and the new or still-open problems compared with the previous run. Link `$T/e2e/verify.md` and `$T/e2e/seamlessness.md`.

Tell the user that the run's service and Slack app are still up. The next run's `prepare.sh` removes them, or `command-center/relay/e2e/teardown.sh "$T"` does it now.

## Rules

- Don't fix anything during a run. Report problems; fixes are separate work, followed by a new run.
- Sub-agents report facts as observed, including failures. Don't soften them in the summary.
- Never write a Slack or Claude token into any file or message.
