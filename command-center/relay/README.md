# @pixie/command-center-relay

The command center's settings, its setup commands and launcher, and its chat side: the `Messenger`
interface, with Slack as the messenger. The command center itself (`command-center/`) runs the
sessions, serves the web app and holds the Slack connection; this package is what it and the
`command-center` command share. The design is in [docs/command-center/review.md](../../docs/command-center/review.md).

## Setup

In Claude Code, install the ouroboros plugin (`/plugin marketplace add yiouli/ouroboros`, then
`/plugin install ob@ouroboros`) and run `/ob:hello`, which offers the command center. It copies the
command center the plugin carries into `~/.pixie-relay/install/`, runs the setup steps below and starts the service; you send one slash command in Slack
and reply with the code it shows. Then, in each project's folder, it adds the folder as a project.
`/ob:command-center` starts a stopped command center later.

At a terminal, `node command-center/relay/dist/bin/command-center.js setup` runs the same steps with prompts.

You need Node.js 24 or later, pnpm (`corepack enable`), Claude Code logged in as the user the service
runs as, and membership of the Slack workspace. Setup offers to install the Slack CLI if it's missing.

### What setup leaves behind

| Path | What it is |
| --- | --- |
| `~/.pixie-relay/config.yaml` | The settings ([config-reference.md](../../docs/command-center/config-reference.md), [an example](config.example.yaml)) |
| `~/.pixie-relay/slack-app/` | The Slack CLI's app project. `.slack/apps.dev.json` records the app it created |
| `~/.pixie-relay/launch.sh` | The launcher the service runs. It starts the command center directly with the tokens the last start through the Slack CLI kept, and runs `slack run` instead when a token is missing or a release changes the app's settings |
| `~/.pixie-relay/env`, `manifest.sha256` | The kept app-level and bot tokens (mode 0600), and the hash of the app settings the Slack CLI last applied |
| `~/.config/systemd/user/pixie-relay.service` or `~/Library/LaunchAgents/com.pixie.relay.plist` | The user service, which restarts the launcher whenever it exits |
| `~/.pixie-relay/launcher.log` | The launcher's and the command center's output |
| `~/.pixie-relay/chat.db` | The chat side's records: dives and the messages it has seen |

### Each setup step

Each prints JSON with `--json`, and none prompts or prints a token.

| Command | Does |
| --- | --- |
| `command-center setup check` | Checks Node.js, the Claude Code login, the Slack CLI and the command center's build |
| `command-center setup login` | Starts the Slack CLI's login, printing the slash command; once logged in, returns the team |
| `command-center setup login --ticket <t> --challenge <code>` | Finishes the login |
| `command-center setup init --owner <U…>` | Writes the settings, without projects, and the app project. Also takes `--machine`, `--port`, `--name`, `--team`, `--manual` and `--force` |
| `command-center setup tokens --discord` | Reads a Discord bot's token from standard input, checks it with Discord and writes it to the env file |
| `command-center setup init --discord --owner <user id> --guild <server id>` | Writes a Discord command center's settings, after checking the bot is in the server. Also takes `--channel`, `--machine`, `--port` and `--force` |
| `command-center setup service install` / `remove` | Installs or removes the user service |
| `command-center setup verify [--wait <s>]` | Waits until the command center reports its Slack connection, and prints the bot's handle |
| `command-center setup slug --dir <d>` | Says whether a folder is a project already |
| `command-center setup project --dir <d> [--remove]` | Adds a folder as a project, or removes it, through the running command center |
| `command-center doctor` | Says why the command center isn't running: the settings, the service, the Slack CLI's login, its Slack side, the web app and the log |

### Upgrades

`/ob:command-center` and `/ob:hello` offer an update whenever a newer release is out, and
`command-center setup update` applies it: it unpacks the new release beside the running one and moves
the service onto it, or back when it doesn't start. A launch through the Slack CLI
applies the manifest, and the launcher takes that path whenever a release changes it, so new scopes
reach the Slack app on their own while the CLI's login works (otherwise `command-center doctor` names
`slack login`), and settings keys of an
earlier release are removed at start (`command-center doctor` lists any that are left).

## Troubleshooting

| Symptom | Where to look | Likely cause |
| --- | --- | --- |
| The service restarts in a loop | `command-center doctor`, `command-center logs` | Read the last lines. A deleted app needs `slack-app/.slack/apps.dev.json` removed, so the next launch makes a new one |
| `command-center doctor` says `slack: not answering` | `command-center logs` | The command center isn't running, or listens on another port than `web.port` |
| The bot stopped answering, and the log shows `invalid_auth` | `command-center doctor` | The Slack CLI's own login expired while a launch needed it. Run setup again: it repeats only the login |
| `command-center doctor` fails `app_settings` | `command-center doctor` | A release changed the Slack app's settings while the Slack CLI's login had lapsed, so the service runs on the old ones. The command center sends you a `/slackauthticket` command in its direct messages: send it, confirm, and reply in that thread with the code Slack shows. It then signs in and pushes the settings itself. Without Slack, run `slack login`; the next start applies them |
| The log shows `kept tokens rejected` | `launcher.log` | Slack no longer takes a kept token. The next launch goes through the Slack CLI, which keeps new ones |
| `command-center setup verify` says `approval_required` | `launcher.log` | A Slack admin must approve the app. Once approved, run setup again |
| `claude was not found on PATH` | `command-center logs` | The service's `PATH`; set `sessions.claude_path` |

## How it fits together

| Part | What it is |
| --- | --- |
| `src/config.ts` | The settings: loading, validation, migration from earlier releases, and the state folder's paths |
| `src/messenger.ts` | The `Messenger` interface the command center's chat side talks to |
| `src/slack/` | The Slack messenger (Block Kit, Socket Mode) and the disconnected status-line marker |
| `src/launch/` | The Slack CLI's launch hooks (`get-manifest`, `start`) and the manifest as code |
| `src/setup/` | The `command-center setup` steps and `command-center doctor` |
| `src/testing.ts` | `FakeMessenger`, for the command center's tests |
| `slack-app/` | The app project template that `command-center setup init` renders into the state folder |

## Tests

| Suite | Command | Proves |
| --- | --- | --- |
| Unit and integration | `pnpm --filter @pixie/command-center-relay test` | The settings, the Slack messenger, the launch hooks and every setup step, with a fake Slack, a fake Slack CLI and a fake service manager |
| Slack CLI contract | `RELAY_SLACK_CLI=1 pnpm --filter @pixie/command-center-relay test test/contract-slack-cli.test.ts` | The installed Slack CLI still has the flags and output setup relies on |

## Manual setup

Use this when the workspace doesn't allow the Slack CLI, or on Windows. You create the app by hand,
and the command center reads the tokens from a 0600 env file.

```bash
export CC="node $PWD/command-center/relay/dist/bin/command-center.js"
```

1. **Create the app.** At <https://api.slack.com/apps>, choose **Create New App → From a manifest**
   and paste `$CC manifest` on the **YAML** tab. On **Basic Information → App-Level Tokens**,
   generate a token with `connections:write`, then install the app.
2. **Store the tokens.** Run `$CC setup tokens` and paste the `xapp-…` token and the bot token
   (`xoxb-…`) on two lines, then press Ctrl-D. Never pass a token as an argument.
3. **Write the settings.** Run `$CC setup init --manual --owner <your member id>`.
4. **Run it.** On Linux or macOS, `$CC setup service install` runs `command-center hook start` directly. On
   Windows, use Task Scheduler to run `node <repo>\command-center\relay\dist\bin\command-center.js hook start` at log on.
5. **Check it** with `$CC setup verify --wait 60`, then set up each project with `$CC setup project`.

After an upgrade that changes the manifest, paste the new `$CC manifest` into the app's settings and reinstall it.

## Discord setup

A command center can talk in Discord instead of Slack: in a private channel of a Discord server that only
the owner and the bot see, with each build's updates there and a private thread for each session the owner
dives into. A machine's command center uses one chat app.

1. **Create the bot.** At <https://discord.com/developers/applications>, create an application. On its
   **Bot** page, turn on **Message Content Intent** and **Server Members Intent**, and reset the token.
2. **Store the token.** Run `$CC setup tokens --discord`, paste the token, then press Enter and Ctrl-D.
3. **Add the bot to the server.** On the **OAuth2 → URL Generator** page, tick the scopes `bot` and
   `applications.commands` and the permissions View Channels, Manage Channels, Send Messages, Send Messages
   in Threads, Create Private Threads, Manage Threads, Manage Messages, Read Message History and Add
   Reactions, then open the URL.
4. **Write the settings.** With Discord's Developer Mode on, copy the server's id and your own user id, and run
   `$CC setup init --discord --owner <your user id> --guild <server id>`. The channel is `cc-<machine>` unless
   `--channel` names another.
5. **Run and check it** with `$CC setup service install` and `$CC setup verify --wait 60`. The service runs
   `command-center hook start` directly: there is no Slack CLI on a Discord machine.
