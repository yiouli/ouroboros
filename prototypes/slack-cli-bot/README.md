# slack-cli-bot (prototype)

An MVP of "Claude Code creates and runs your Slack bot". We built it to find out whether this
approach can replace [`command-center/relay`](../../command-center/relay). It shares no code with
the relay.

It has three parts:

- **App creation and tokens: the Slack CLI.** The project uses custom hooks
  (`template/.slack/hooks.json`). `slack run` creates the app from `manifest.json`, installs it, and
  starts the `start` hook with `SLACK_APP_TOKEN` (xapp) and `SLACK_BOT_TOKEN` (xoxb) in the
  environment (`sdk-managed-connection-enabled`). It is the only documented route that yields both
  tokens without the user opening api.slack.com.
- **Bridge: [cc-slack](https://github.com/Shaing/slack-agent-bridge)** (MIT), pinned by commit in
  `template/bridge.lock` and run with `uvx`. Socket Mode, one Slack thread per Claude Agent SDK
  session, Approve/Deny buttons for permissions, and a thread → session map that persists across
  restarts.
- **Driver: the `create-slack-bot` skill.** Claude logs the CLI in with Slack's ticket flow
  (`slack login --no-prompt`, then `/slackauthticket` in Slack, then `--ticket/--challenge`),
  scaffolds the project, runs it under a restart loop, and smoke-tests it.

The user does four things: send the slash command, read back the challenge code, DM the bot, and
(optionally) `/invite` it to a channel. The relay's setup takes about 15 manual steps across
api.slack.com, token copying, and channel/user ID lookups.

## Layout

```
.claude-plugin/plugin.json
skills/create-slack-bot/SKILL.md   the flow Claude follows
bin/scaffold                       template → ~/.local/share/claude-slack-bots/<slug>/
template/
  .slack/{hooks.json,config.json}  Slack CLI project: get-manifest + start hooks
  manifest.json                    scopes, events, Socket Mode
  bridge.lock                      pinned cc-slack spec
  bin/get-manifest                 hook (ignores the CLI's --source argument)
  bin/start                        hook: auth.test → state/identity.json, scrub SLACK_CLI_*, exec cc-slack
  bin/run                          one `slack run` (reuses the app in .slack/apps.dev.json)
  bin/supervise                    restart loop with backoff → state/run.log
  bin/install-service              systemd user unit / launchd agent
```

## Try it

```bash
claude --plugin-dir prototypes/slack-cli-bot
> make me a Slack bot for this repo
```

## Relay vs. this prototype: what to compare

| | slack-relay | this prototype |
|---|---|---|
| Setup | ~15 human steps (app from manifest, xapp, xoxb, IDs, config) | ~4, all in Slack |
| Session model | interactive `claude` on a pty with an MCP channel server, hooks | Agent SDK `query()` per thread (cc-slack) |
| Roles | requester vs owner: `ask_requester` / `ask_owner`, private case thread, escalation | one allowlist (`CC_ALLOWED_USERS`); everyone allowed is trusted the same |
| Permission prompts | to owners, in the case thread | Approve/Deny buttons, in the same thread |
| Streaming | none mid-turn; final message only | live-edited status and tool lines |
| Rules/routing | TypeScript rules file, multiple workspaces by channel | `cwd:` prefix per thread inside `CC_ALLOWED_ROOTS` |
| Token storage | env file (0600) or keychain | never on disk; held by `slack run` |
| App type | normal app | CLI "(local)" dev app; `slack run` ends at 24 h idle or on an auth error, so it runs under a restart loop |

Questions this prototype has to answer before it can replace the relay:

1. Does `slack run` create and install the app on a **free** workspace? Not checked yet.
2. Does the restart loop keep the bot up for days? `slack run`'s 24 h idle exit and the "(local)"
   app's long-term behavior aren't documented for daemon use.
3. Can the requester/owner split be added to cc-slack, or kept as an equivalent? This is the
   relay's main feature, and cc-slack has no counterpart.
4. Workspaces that require admin approval: what does `slack run` do, and can the skill detect it?
