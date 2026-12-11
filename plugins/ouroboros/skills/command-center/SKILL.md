---
name: command-center
description: Starts the command center (the web page of this machine's Claude Code sessions, with Slack direct messages from its bot), offers an update when a newer one is out, and says where it is. Sends a machine never set up to /ob:hello.
---

# /ob:command-center

Start the command center on this machine and tell the user where it is. This command never sets
anything up: setup is part of `/ob:hello`, which asks for the Slack login that the first start needs.

The command center ships inside the ob plugin and is copied from it into a folder of its own,
`~/.pixie-relay/install/current`. `<install>` is that folder and `CC` is
`node <install>/command-center/relay/dist/bin/command-center.js`. The user never needs a pixie-swe checkout.

## 1. Find the install

```bash
i="${PIXIE_COMMAND_CENTER_INSTALL:-${PIXIE_RELAY_STATE_DIR:-$HOME/.pixie-relay}/install/current}"; [ -f "$i/command-center/relay/dist/bin/command-center.js" ] && [ -f "$i/command-center/dist/main.js" ] && echo "install $i"
for d in "$PIXIE_SWE_DIR" "$(git rev-parse --show-toplevel 2>/dev/null)" ~/pixie-swe; do [ -n "$d" ] && [ -f "$d/command-center/relay/dist/bin/command-center.js" ] && [ -f "$d/command-center/dist/main.js" ] && { echo "checkout $d"; break; }; done
```

- **It prints an `install` line:** `<install>` is that folder. Go to step 2.
- **Only a `checkout` line:** an earlier version set the command center up from that checkout. `CC` runs from
  the checkout for step 2 only, and step 3 moves it to the plugin's copy. Never change, pull or build the checkout.
- **Nothing:** the command center was never set up here. Say so in one sentence, tell the user to run
  `/ob:hello` (it offers the command center), and stop. Never look anywhere else.

## 2. Check the state

Run `$CC doctor --json`; it only reads.

| Doctor says | Do |
| --- | --- |
| `config` check fails | Never set up here. Tell the user to run `/ob:hello`, and stop |
| `slack_cli_login` check fails | The Slack login is broken: say so as step 4's `not_authorized` rule says, and stop |
| `app_settings` check fails, and the rest pass | It runs, on the Slack app settings of an earlier version: say so as step 4's `app_settings` rule says, then go to step 3 |
| `healthy: true` | It is already running: go to step 3, then step 5 |
| `config` passes and `healthy` is false | Stopped or broken: go to step 3, then step 4 |

## 3. Check for an update

**When `CC` runs from a checkout** (step 1 found only a `checkout` line) and doctor's `config` check passes, the
command center needs moving to the plugin's copy first. Ask one `AskUserQuestion` question: "The command center runs from
the pixie-swe checkout `<dir>`. Move it to the copy in the ob plugin? It stops for a few seconds; the checkout isn't
changed." The options are "Move the command center to the plugin's copy" and "Skip the update", **neither labelled
`(Recommended)`**, and only the first is a yes, as below. On a yes, run
`bash "${CLAUDE_SKILL_DIR}/../hello/scripts/install-from-plugin.sh"` exactly so (it prints one JSON object). On `ok: true`, `<install>` is its `install`; run `$CC setup update --json`
with `CC` from there and handle the answer as a yes below does. On an error, quote `message`, then go on as doctor
said, on the checkout. On a skip, go on as doctor said.

Otherwise, when doctor's `config` check passes, run `$CC setup version --json`. It compares the newest copy of
the plugin's command center, which each Claude Code session start offers, with the installed build and the build
the service runs.

- **`state: "update_available"` or `"restart_needed"`:** ask one `AskUserQuestion` question. For an
  update: "Update the command center from `<from>` to `<to>`? It stops for a few seconds." For a restart:
  "Restart the command center on its newest build `<to>`? It stops for a few seconds." `<from>` is
  `running.id`, or `installed.id` when `running` is null, and `<to>` is `newest.version`
  (`installed.id` for a restart), each in full. The options are "Update the
  command center" ("Restart the command center" for a restart) and "Skip the update". **Neither is
  labelled `(Recommended)`.** When the question tool isn't available, ask the same question in plain
  text, with the two options as one numbered item, and end your turn.
  - **Only an answer that picks the first option is a yes.** Silence, "accept all recommended" and
    anything else are a skip.
  - **On a yes:** run `$CC setup update --json`. That answer is the only approval it needs: never run
    a copy, `git pull`, a build, `setup service remove` or `systemctl` yourself for an update. On `ok: true`,
    note `to`, `viewer.url` and `slack_connected`, and go to step 5: the service is running. On
    `update_failed`, quote `message`, say whether `rolled_back` is true (the previous build runs
    again) or false (the service is stopped, and the message says how to start it), and stop. On
    `update_blocked` with `reason: "inside_service"`, say the update has to run from Claude Code in a
    terminal, because it stops the service this session runs in.
  - **On a skip:** go on as doctor said.
- **`state: "blocked"`** (`reason: "unsupported_platform"`): say in one line that the command center ships for
  Linux x64 and macOS only, offer nothing, and go on as doctor said.
- **`state: "current"`:** go on as doctor said.

"As doctor said": `healthy: true` goes to step 5, and a stopped service to step 4.

## 4. Start it

Run `$CC setup service install --json`. It installs the user service if needed and starts it
(systemd on Linux, launchd on macOS), and leaves a running one alone. Then run
`$CC setup verify --wait 60 --json`.

- **`state: "connected"` and `viewer.ok` true:** go to step 5.
- **`state: "starting"` or `viewer.ok` false:** run verify once more. If it still fails, run
  `$CC doctor --json` and report the failing checks with their `detail`, including `launcher_log`.
- **`approval_required` or `app_record`:** the Slack side needs the user. Say which, and tell them to
  run `/ob:hello`.
- **`not_authorized`, or doctor's `slack_cli_login` check fails:** the command center can't start until
  the Slack login on this machine is renewed. Lead with that, in one sentence: "The Slack login on this machine
  expired, so the command center can't start." Quote the check's `detail`, and doctor's `launch` check's
  `detail` when it has one (how many launches failed since when). Tell the user to run `slack login` in a
  terminal on this machine (it shows a command to send in Slack, then asks for the code Slack answers with),
  and then to run `/ob:command-center` again, which starts it at once; the service also retries on its own
  within five minutes. Stop.
- **doctor's `app_settings` check fails:** the command center runs, but this version's Slack app settings,
  such as a new permission, wait for the Slack login on this machine. Say so in one sentence, quote the check's
  `detail`, and tell the user to run `slack login` in a terminal on this machine; the service applies the
  settings at its next start, such as the next update. Never restart it for this yourself: a restart cuts off
  every session it runs. Then carry on with the step you were on.
- **Any other error:** quote `message`, run `$CC doctor --json`, report what it says, and stop.

## 5. Report

The report is a chat reply, written by the standard the session carries.

Give the page's address from the `viewer` check (`viewer.url` from verify) and say it opens in a
browser on this machine. When doctor's `config`
check says no project is set up yet, say that `/ob:hello` in a project's folder sets it up. Say nothing is new if it was already running. After an update, say which commit it
runs now, and whether Slack is connected.

## Rules

- Start the service only through `CC`; never run the command center yourself, and never edit the
  unit file, the hooks file or `slack-app/`.
- Never print, ask for or store a Slack token. No command here prints one.
