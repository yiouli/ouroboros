# The command center step

The command center is a web page that shows the Claude Code sessions of the folders set up as projects
on this machine, with Slack or Discord inside it: the bot's direct messages with the owner (on Discord, a
private channel only the owner and the bot see) carry each build's updates, and a live thread of any
session the owner dives into. One user service runs it for every project, so
it starts at login. After
setup, `/ob:command-center` starts it again and says where it is. It ships inside the ob plugin and is
copied from it into a folder of its own, `~/.pixie-relay/install/current`, so the engineer needs no pixie-swe
checkout, pnpm, `gh` or build: only Node.js 24.

The step is optional: it runs only when the engineer picks Slack or Discord in round one's project-wide
menu, and that pick is the yes, so the step asks nothing more about setting it up. Without that pick it changes
nothing on the machine. `<install>` is the install folder and `CC` is
`node <install>/command-center/relay/dist/bin/command-center.js`. `INSTALL` is
`bash "${CLAUDE_SKILL_DIR}/scripts/install-from-plugin.sh"`: it copies this plugin's command center into the
install folder and prints one JSON object. Run it exactly so, never as a command of your own.

## 1. State check (hello's step 3, on the Slack pick)

Run these two commands exactly:

```bash
i="${PIXIE_COMMAND_CENTER_INSTALL:-${PIXIE_RELAY_STATE_DIR:-$HOME/.pixie-relay}/install/current}"; [ -f "$i/command-center/relay/dist/bin/command-center.js" ] && [ -f "$i/command-center/dist/main.js" ] && echo "install $i"
for d in "$PIXIE_SWE_DIR" "$(git rev-parse --show-toplevel 2>/dev/null)" ~/pixie-swe; do [ -n "$d" ] && [ -f "$d/command-center/relay/dist/bin/command-center.js" ] && [ -f "$d/command-center/dist/main.js" ] && { echo "checkout $d"; break; }; done
node --version
```

An `install` line names `<install>`. With only a `checkout` line, an earlier version set the command center up
from that checkout: `CC` runs from it for the state check, and the state is `legacy` when its `config` check
passes. Never change, pull or build a checkout. When either line printed, run `$CC doctor --json`, which only reads.
Never look anywhere else.

**When an `install` line printed and doctor's `config` check passes, run `$CC setup version --json` next, before
you decide the state**, even when doctor says `healthy: true`: a healthy service can still run an old build. It only
reads: it compares the newest copy of the plugin's command center, which each Claude Code session start offers, with
the installed build and the build the service runs.
Its `state` decides the `outdated` row below, which comes before `running`.

The state is the first row that holds:

| State | When | On the Slack pick |
| --- | --- | --- |
| `old-node` | `node --version` is below 24 | nothing runs |
| `legacy` | only a `checkout` line printed and doctor's `config` check passes | the move to the plugin's copy; when the service is stopped, the restart too |
| `outdated` | doctor's `config` check passes and `setup version` says `update_available` or `restart_needed` | the update; when the service is stopped, the restart too |
| `running` | doctor says `healthy: true` | nothing to set up; the project step (6.8) runs at finish |
| `stopped` | doctor's `config` check passes and `healthy` is false | a restart |
| `absent` | anything else: no install, or a failing `config` check | the setup |

## 2. The Slack pick (hello's step 3)

The Slack pick is the step's yes in every state, so the step offers nothing and asks no menu of its own:

- `absent`: set it up.
- `stopped`: start the service again, with no Slack login and no new config.
- `outdated`: update it, and for one that is also stopped, start it after the update. The update stops
  it for a few seconds.
- `legacy`: move it to the plugin's copy; the checkout isn't changed.
- `running`: nothing to set up; only this folder's project step (6.8) and the status update (6.9) run.
- `old-node`: nothing runs. hello's step 3 shows the Node.js 24 step first; after its Done, run the state
  check again.

When `setup version` says `blocked`, there is no update; the summary line says why.

## 3. Background install (hello's step 3, right after the Slack pick)

For `absent`, run `$INSTALL` as one Bash call with `run_in_background: true`, always, even when no
other question is left in round one: §4 waits for it.
It copies this plugin's command center into `~/.pixie-relay/install/<version>/` and points `current` at it;
its JSON names the install folder. Then go on at once with round one's questions; don't wait for it or read its output yet. Never
clone pixie-swe or build the command center.

`stopped`, `legacy` and `outdated` install nothing here: §4 does.

## 4. Finish (hello's step 7, before the lanes start)

1. When the background install has not reported back, wait for its notification. On `ok: true`, `<install>` is
   its `install`. On an error, keep `error` and `message` for the summary and stop the command center step.
2. Follow §6 below from 6.1 to its end, with `<install>` from step 1. Its rules (6.7) are yours while you follow it.
3. Its Slack message, with the slash command in its own code block, ends your turn. The next message
   carries the code. A restart (`stopped`) needs no Slack login and asks nothing.
4. For `running`, skip §6 up to 6.8: the machine is set up, so only this folder's project step and the morning
   summary (6.9) run.
5. For the move (`legacy`), run `$INSTALL` first; on `ok: true`, `CC` runs from its `install` from here on,
   and you go on as for the update. On an error, keep `message` for the summary and go on as the service's state
   says, on the checkout.
6. For the update (`outdated`, or `legacy` after its install), run `$CC setup update --json` first. The Slack
   pick is the only approval it needs: never run a download, `git pull`, a build, `setup service remove` or `systemctl`
   yourself for an update. On
   `ok: true` the service runs the new build: go to 6.8. On `update_failed`, keep `message`, `failed_step` and
   `rolled_back` for the summary; when `rolled_back` is true the previous build runs, so go to 6.8, and when
   it is false, stop. On `update_blocked` with `inside_service`, say the update has to run from Claude Code in a
   terminal, and go on as without it.

## 5. The summary line (hello's step 10)

One line, by how the step ended, worded as below:

- `Command center: running at <url>, this project added`: the `viewer.url` from `setup verify`, or the
  doctor's `viewer` check for `running` (leave `this project added` out when 6.8 didn't finish).
  When 6.9 ran, add `, status update at <time>` (or `, no status update`) to this line and to the updated one.
- `Command center: updated to <to>, running at <url>, this project added`.
- `Command center: update failed at <failed_step>; <the previous build runs again | it is stopped: command-center setup service install starts it>`.
- `Command center: running at <url>; the plugin carries no command center for this platform, so it can't update`.
- `Command center: skipped (run /ob:hello again and pick Slack to set it up)`.
- `Command center: needs Node.js 24 or later (found <version>)`.
- `Command center: not finished: <error or failing check>: <what the setup skill's table says to do>`.

## 6. Setup procedure

You run every step. The user does two things: send one slash command in Slack, and reply with the code Slack shows. Every fact you need (the ticket, ids, the bot's handle, the URL, errors) comes from command output. Don't guess one. `CC` is as defined at the top; `<install>` is the install folder from §1 or §4.

### 6.1 Node.js and the install

Run `node --version`. The command center needs Node.js 24 or later, and the service runs it on the same `node` that runs `CC`. On anything older, stop: say the command center needs Node.js 24 or later, and ask the user to install it (for example with `nvm install 24`, or from nodejs.org). Don't install Node.js yourself, and don't go on with the old one.

When `<install>/command-center/relay/dist/bin/command-center.js` or `<install>/command-center/dist/main.js` is missing, run `$INSTALL` and use the `install` it prints. Updating a machine that is set up goes through `$CC setup update --json` (§4), never a download, a pull or a build by hand.

### 6.2 Already set up?

Run `$CC doctor --json`. When its `config` check passes, this machine was set up earlier:

- **`healthy: true`:** it is running. Give the command center's URL from the `viewer` check, and stop.
- **Otherwise:** fix the failing checks as the table in 6.6 says, then run 6.5 and 6.6. Never run `login` or `init` again for a combo that only stopped.

A failing `config` check means it was never set up: go on to 6.3.

### 6.3 Preflight

Run `$CC setup check --json`. Every step prints one JSON object, and `"ok": false` comes with `error` and `message`.

- **`viewer.node_ok` false:** stop as in 6.1.
- **`viewer.built` false:** install as in 6.1, then run `check` again.
- **`claude_logged_in` false:** the service runs Claude on the login stored for this user. The user may be signed in to the Claude they are talking to through a token or another config dir, so don't say they aren't logged in. Say once that the service needs a stored login, and ask them to run `claude auth login` in a terminal.
- **`slack_cli` null:** on the Slack pick, ask before installing the Slack CLI. If the user agrees, run the command in `slack_cli_install`, then run `check` again. A Discord command center needs no Slack CLI.
- **`warnings`:** mention each one once.

### 6.4 Slack login (the user's two actions, on the Slack pick)

Run `$CC setup login --json`.

- **`already_authorized: true`:** note `team_id` and `user_id`. If `teams` lists more than one workspace, ask which one the bot joins, and if it isn't listed, run `login --new --json`. Otherwise go on.
- **Otherwise the result has `slash_command`.** Put it in your message in its own code block, so the user can copy it, never inside a question prompt:

  ````
  Send this in any channel or DM of the Slack workspace the bot should join, and approve the dialog:

  ```
  /slackauthticket …
  ```

  Then reply with the code Slack shows.
  ````

  Ask nothing else in that message: the machine's setup needs no channel and no directory, and the project comes in 6.8. End your turn and wait. Never guess the code. Then run `$CC setup login --ticket <ticket> --challenge <code> --json`. Its `user_id` is the user's own Slack id, which makes them the owner.

### 6.4D Discord: the bot and the ids (instead of 6.4, on the Discord pick)

Discord has no command-line login, so the owner makes the bot in Discord's developer portal and stores its
token. In one message, as numbered steps, ask them to:

1. Open https://discord.com/developers/applications, click New Application and name it (such as "ob").
2. On its Bot page, turn on Message Content Intent and Server Members Intent, click Reset Token, and copy
   the token.
3. In a terminal of their own, run `<CC> setup tokens --discord` (`CC` written out in full), paste the token,
   then press Enter and Ctrl-D. It checks the token with Discord and stores it in the command center's env file;
   it never prints it.
4. On the OAuth2 page's URL Generator, tick the scopes `bot` and `applications.commands`, and the bot
   permissions View Channels, Manage Channels, Send Messages, Send Messages in Threads, Create Private Threads,
   Manage Threads, Manage Messages, Read Message History and Add Reactions. Open the URL it makes and add the
   bot to the server the command center should talk in.
5. In Discord's settings, under Advanced, turn on Developer Mode. Then right-click the server's icon and click
   Copy Server ID, and right-click their own name and click Copy User ID, and reply with both ids.

Ask nothing else in that message, and end your turn. Never ask for the token in chat. With the ids, go to 6.5,
whose `init` checks the token and that the bot is in the server.

### 6.5 Configure and start

```bash
$CC setup init --owner <user_id> --json
$CC setup service install --json
```

On the Discord pick, `init` is `$CC setup init --discord --owner <user id> --guild <server id> --json`. It
answers `not_authorized` when the token is missing or refused (repeat 6.4D's step 3) or the bot is not in the
server (repeat its step 4). The command center talks in a private channel it makes, `cc-<machine>`, which only
the owner and the bot see; add `--channel <name>` to `init` only when the owner names another.

Tell the user each default once: they are the only owner, so only they can chat with sessions and answer their approvals; the app is named "Pixie" followed by this machine's name; the command center listens on port 3400. Add `--port <n>` to `init` only if they name a port, or `config_exists` says a different config is there (show what would change, and add `--force` only if they agree).

`service install` installs a user service (systemd on Linux, launchd on macOS) and starts it. Mention its `warnings`. Run it again any time to start a stopped service: it leaves a running one alone.

### 6.6 Verify

Run `$CC setup verify --wait 60 --json`.

- **`state: "connected"`:** done once `viewer.ok` is true. Tell the user, and end your turn:
  - the command center is at `viewer.url`; open it in a browser on this machine;
  - the bot is `@<bot_handle>` (the exact `bot_handle` from this output);
  then go on to 6.8 for this folder.
- **`viewer.ok` false:** the command center is connected to Slack but its page doesn't answer yet. Run verify again once. If it still doesn't, run `$CC doctor --json` and report the `viewer` and `launcher_log` checks.
- **`state: "starting"`:** run verify again. After two tries, run `$CC doctor --json` and act on it.

| Error or failing check | Do |
| --- | --- |
| `ticket_invalid` | Tickets are single use. Run `login` again, and show the new command |
| `not_member` | Ask the user to send the command from an account in the workspace the bot should join |
| `approval_required` | Say a Slack admin must approve the app, and stop. Running this skill again after approval finishes |
| `not_authorized`, `slack_cli_login` | Repeat 6.4, then `service install` |
| `service_failed`, `service` | Run `service install`. If it still fails, show `message` and `log_tail`, and run `$CC doctor --json` |
| `invalid_input` | Fix the flag that `message` names |
| `app_record` | The next launch creates a new Slack app. Confirm with the user before running `service install` |
| `viewer` | Read `launcher_log`; a command center that can't start is usually a build missing or a Node.js older than 24 |
| `command_failed` | Quote `message`. Run `$CC doctor --json`, report what it says, and stop |

Machine setup is done when verify says `connected` with `viewer.ok` true. Never call it done before that.

### 6.7 Rules

- Start, stop and configure the service only through `CC` (`setup service install`, `doctor`), and restart it only as 6.1 says. Don't run the command center yourself, and don't edit the generated unit, the hooks file or `slack-app/`.
- Never print, request or store a Slack or Discord token. No command here prints one.

### 6.8 This folder as a project

The command center shows only the folders set up as projects. Run this
once the service runs: after 6.6 says `connected`, or at once when the state check found it `running`.
It runs in the engineer's project folder, the one hello runs in, never in the install folder.

1. Run `$CC setup slug --dir "$PWD" --json`. When `project` is not null, this folder is a project
   already: say so, and stop. When the `dir` in `project` is another folder, this one is a worktree or
   a subfolder of that project and its sessions count there: say so, naming that folder.
2. Run `$CC setup project --dir "$PWD" --json`. It asks nothing.
3. Act on the answer:

| Answer | Do |
| --- | --- |
| `ok: true` | Say the folder is now a project. Done |
| `already_project` | This folder is a worktree or a subfolder of the project at `used_by`, and its sessions count there: say so, naming that folder. Done |
| `not_running` | Run `$CC setup service install --json`, then step 2 again once |
| `starting` | The service runs but has not connected to Slack yet, which a first start can take minutes to do. Run `$CC setup verify --wait 120 --json`, then step 2 again, up to three times; never reinstall the service for it. When it still says `starting`, the summary line is `not finished` with that |

Setup in a second folder adds a project to the same service: never run `init` or `service install`
again for it beyond what this table says.

### 6.9 The status update

The command center's supervisor sends the owner one Slack direct message a day about this machine's work,
grouped as needs you, moving, stuck and done, at a time the owner chooses. Run this step after 6.8, however
6.8 ended, in every state that leaves a command center set up: `running`, a set-up or restarted one
(`absent`, `stopped`) once 6.6 says `connected`, and an `outdated` or `legacy` one whether the update ran or
was blocked. A skipped setup, `old-node`, or a setup that stopped before `connected` skips it. It needs no
yes of its own.

1. Ask one question with `AskUserQuestion`, "What time should the command center send your status update?",
   with these options in this order: `08:30 (Recommended)` and `No status update`. A different time is typed in the
   prompt's own answer, as `HH:MM` in 24-hour local time.
2. Run `$CC setup supervisor --morning-summary <HH:MM, or off for no status update> --json`. It keeps the
   supervisor's other settings, and writes the `ob` this shell runs, so the service finds ob's work records.
3. Act on the answer:

| Answer | Do |
| --- | --- |
| `ok: true` | Say the time the summary goes out, from `file`. Quote each of `warnings` once |
| `invalid_input` naming `--morning-summary` | Ask for the time again as `HH:MM`, then step 2 once more |
| `invalid_input` naming an unknown step | This build has no supervisor yet: say the status update needs a newer command center, and go on |

## 7. The setup in Slack (hello's steps 7 to 10)

The command center's supervisor shows the owner a build in their Slack direct messages from its work
record: one status message edited in place, and a reply with buttons for each question only the owner can
answer. A setup writes the same record, with kind `setup`, so the owner follows it and answers round two
there too. Start it when `$CC doctor --json` says `healthy: true` at hello's step 7.2, whatever the state check
called it: an outdated command center that runs still reads the record. Otherwise nothing reads it, so start
none. In one message:

1. `work_start` with `kind: "setup"`.
2. `work_requirements` with one short paragraph: what round one picked, and which project-wide tools work.
3. `work_stage setting_criteria`, then `work_criteria` with one item per picked activity of each unit, in
   the status table's order, such as "api: checks" and "api: run".
4. `work_stage planning_tasks`, then `work_tasks` with one task per unit you set up, named by the unit.
5. `work_stage building`.

Then, as the sitting goes on: each unit's task goes `building` when its work starts and `done` when it
returns, with its criteria `passed` or `failed`; each round-two question becomes a `work_block` right before
its prompt and is cleared with `work_unblock` once answered; and the close calls `work_stage delivered`
(hello's steps 7 to 10 say when). Keep the ids each call returns, so each later call names the right task, criterion or blocker. Without a
record, skip every `work_` call this skill names.
