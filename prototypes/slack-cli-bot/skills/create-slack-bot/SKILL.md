---
name: create-slack-bot
description: Use when the user wants a Slack bot backed by Claude Code on this machine ("make me a Slack bot", "let my team talk to Claude Code from Slack", "run Claude in our Slack"). Creates the Slack app, installs it, and runs it through the Slack CLI, so the user never opens api.slack.com; each Slack thread becomes its own Claude Code session. Also covers checking, stopping, and turning an existing bot into a service.
---

# Create and run a Claude Code Slack bot

The user's part is about four actions, all in Slack: send one slash command, read a code back to
you, then message the bot. You do everything else. Never send them to api.slack.com or to a
separate terminal.

How it works: a Slack CLI project (`.slack/hooks.json` plus `manifest.json`) whose `start` hook runs
[cc-slack](https://github.com/Shaing/slack-agent-bridge), a Socket Mode bridge where each Slack
thread is one Claude Agent SDK session. `slack run` creates the app, installs it, and hands the
hook the bot token (`xoxb`) and the app-level token (`xapp`) as environment variables. The tokens
never touch disk.

`PLUGIN` below is this plugin's root: the directory two levels above this file.

## Step 1: Check prerequisites

```bash
for t in python3 git curl uvx claude; do command -v $t >/dev/null || echo "missing: $t"; done
claude auth status 2>/dev/null | head -3   # bot sessions run on this Claude login
```

- `uv` missing: `curl -LsSf https://astral.sh/uv/install.sh | sh`, after the user agrees.
- `claude` must be logged in. If it isn't, the user runs `claude` once and logs in (human step).

Find the Slack CLI. Use the first match and call it `SLACK` below:

1. `~/.slack/bin/slack`, if it is executable. Only the official installer writes there.
2. `slack`, but only if `slack _fingerprint` prints `d41d8cd98f00b204e9800998ecf8427e`.
3. Otherwise ask whether to install it, then run
   `curl -fsSL https://downloads.slack-edge.com/slack-cli/install.sh | bash` and go back to (1).

If `SLACK` is not `~/.slack/bin/slack`, export `SLACK_CMD=<it>` for every script call below.

## Step 2: Ask what to build

Use AskUserQuestion, one question per item:

- **Bot name.** Shown in Slack, at most 35 characters. Suggest "Claude Code".
- **Working directory.** Where new sessions start. Suggest the current repo.

Don't ask about scopes, tokens, or Socket Mode. The template handles them.

## Step 3: Log the CLI in to the workspace (human: two actions)

Skip this step if `$SLACK auth list` already shows the workspace the user wants. Login is per
workspace, so other workspaces in the list don't count.

1. Run `$SLACK login --no-prompt`. It prints `/slackauthticket <ticket>` and exits. Keep the ticket.
2. Put the full `/slackauthticket …` line in your message text, in its own code block, so the user
   can copy it. Don't put it inside an AskUserQuestion prompt. Tell them to send it in any channel
   or DM of the workspace the bot should join (Slack web works) and approve the modal. Slack then
   shows a short challenge code.
3. End your turn and wait for the user to reply with the code. Never guess it.
4. Run `$SLACK login --ticket <ticket> --challenge <code>`, then `$SLACK auth list`, and note the
   **team ID**.

Tickets are single-use and expire. If step 4 fails, start over from step 1 with a new ticket.

## Step 4: Find the user's Slack member ID

The bot only obeys allowed member IDs. The person who just logged in is the obvious first one:

`$SLACK auth list` prints it as `User ID: U…` under the workspace's entry. If it's missing, ask the user: in Slack, profile → ⋮ → **Copy member ID**.
To add teammates, ask for their member IDs too (comma-separated).

## Step 5: Scaffold the project

```bash
DIR=$("$PLUGIN/bin/scaffold" --name "<bot name>" --team <T…> --user <U…[,U…]> --cwd <dir>)
```

It writes `~/.local/share/claude-slack-bots/<slug>/`, which holds no secrets, and fetches the
bridge. Run it once only. If the directory exists, reuse it instead (go to step 6).

## Step 6: Start it

Run this in the background with the Bash tool's `run_in_background`, so the user can keep working:

```bash
"$DIR/bin/supervise"
```

`supervise` calls `bin/run` (that is, `slack run --team|--app … --manifest-source local --hide-triggers`)
and restarts it whenever it exits. On the first run the CLI creates "<bot name> (local)" in the
workspace and installs it.

Watch `$DIR/state/run.log` until one of these appears (usually within 30 s):

| Log line | Meaning | Do |
|---|---|---|
| `start: bot @… (U…) in …` then `socket mode connected` | Running | Step 7 |
| `config error: …` | Bad `bot.env` | Fix the named key and restart |
| `auth.test failed` / `invalid_auth` | The CLI's install didn't produce working tokens | Read the lines before it. Re-run step 3 if the login expired |
| Approval or request wording (`app_approval`, `request`) | The workspace requires admin approval for apps | Tell the user plainly that a Slack admin must approve the app. `$SLACK app --help` lists the request command. Stop here |
| A prompt or `not a TTY` | The CLI wanted to ask something | Read the question, add the matching flag to `bin/run`, restart |

`$DIR/state/identity.json` holds the bot's handle and user ID once the start hook has run.

## Step 7: Smoke test (human: one or two actions)

Tell the user, using the handle from `identity.json`:

- **DM:** open **Apps → <bot name> (local)** in Slack and send `what's in this directory?`
- **Channel:** run `/invite @<handle>` in a channel, then post `@<handle> hello` there.

The bot replies in a thread. A reply in that thread continues the same Claude session. A new
top-level message starts a new one. Risky tool calls show **Approve / Deny** buttons. Typing `!help`
in a thread lists the commands (`!stop`, `!mode`, `!model`, `!status`, `!new`, …).

Confirm a reply arrived by asking the user, or from the bridge's lines in `run.log`. Only then say
the bot is done.

## Step 8: Keep it running (optional, ask first)

The background `supervise` dies with this Claude Code session. To make it survive logout and
reboot, stop it and install a user service:

```bash
kill "$(cat "$DIR/state/supervise.pid")"
"$DIR/bin/install-service"            # systemd user unit on Linux, launchd agent on macOS
"$DIR/bin/install-service" --remove   # to undo
```

## Operating an existing bot

- Status: `tail -n 50 "$DIR/state/run.log"`; `systemctl --user status claude-slack-bot-<slug>`
- Stop: `kill "$(cat "$DIR/state/supervise.pid")"`, or `install-service --remove`
- Change name or scopes: edit `$DIR/manifest.json`. A running `slack run` notices the change and
  reinstalls the app.
- Change who can use it, or the directory: edit `$DIR/bot.env`, then restart.
- Delete the app: stop the bot, then run `$SLACK app delete --app <A…>` from `$DIR`.
  `$SLACK app list` shows the ID.

## Rules

- Never print, log, or write the Slack tokens. Only `slack run` holds them, and it passes them to
  `bin/start`, which strips the CLI's duplicate copies before Claude sessions start.
- Run exactly one `supervise` or service per bot. Slack spreads events across all open Socket
  Mode connections, so two copies would split the conversation between them.
- This is a "(local)" CLI dev app: `slack run` ends after 24 h idle and on auth errors, and the
  supervisor or service restarts it. Running it long-term this way isn't a use Slack documents.
