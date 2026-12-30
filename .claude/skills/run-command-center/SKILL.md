---
name: run-command-center
description: Launch the command center's web app in this worktree's environment on Pixie's hosted service, drive it in a headless browser (sign in, projects, a session, a new Claude Code session), screenshot it, and stop it. Use when asked to run, start, try, screenshot, smoke-test or check the command center's web app or a change to it in a real environment.
---
<!-- ob:generated from .ouroboros/profile.yaml units.command-center.run; ob skills sync rewrites this block -->
| Fact | Value |
| --- | --- |
| Prerequisites | `Node.js 24 or newer (package.json engines), pnpm through corepack, git` |
| Setup | `pixie-env up --wait 1800` |
| Build | `pixie-env up --wait 1800 && pixie-env exec "$(pixie-env status \| awk 'NR==1{print $1}')" command-center -- pnpm --filter "@pixie/command-center..." build` |
| Config | `CCV_PASSWORD=The web app's sign-in password; the environment spec sets a fixed test value, and the API takes it as a bearer token, CLAUDE_CODE_OAUTH_TOKEN=A Claude Code subscription token (claude setup-token) that the sessions the command center starts sign in with; the project's stored pixie-env secret, CCV_ENV=production in the environment, so the built web app is served, HOME=The fixture's home folder, whose .claude holds the sessions the web app lists, PIXIE_RELAY_CONFIG=The command center's settings file (projects and Slack), made by the fixture; it reads the Slack tokens from SLACK_APP_TOKEN and SLACK_BOT_TOKEN, and makes the Slack test user the owner, SLACK_APP_TOKEN=The test Slack app's app-level token (xapp-, Socket Mode): one standing app in the test workspace, apart from the app the owner's own command center runs as; the project's pixie-env secret, which the owner stores with pixie-env secret set. The copy connects with it only while the driver switches Slack on (env/cc-slack), SLACK_BOT_TOKEN=The test Slack app's bot token (xoxb-); the project's pixie-env secret, which the owner stores with pixie-env secret set, SLACK_TEST_USER_ID=The Slack test user's member id (U...), a separate account in the test workspace, never the owner's own; the project's pixie-env secret. The fixture makes it the copy's owner, and the driver acts in Slack as that user from the test browser's saved sign-in` |
| Launch | `pixie-env up --wait 1800` |
| Ready check | `curl -sf "$(pixie-env status \| awk '$1=="command-center"{print $2}')/api/version" \| grep -q "\"version\""` |
| Surface | `gui` |
| Driver | `bash .claude/skills/run-command-center/drive.sh` |
| Sign in | `The spec's test password (CCV_PASSWORD), typed on /login; the API takes it as a bearer token` |
| Seed | `command-center/scripts/e2e/prepare_fixture.sh, run by the service at start: projects demo and plain with mock-global-claude-dir's sessions` |
| Test user | `The Slack test user (SLACK_TEST_USER_ID) in the test workspace that holds the test Slack app, a separate account from the owner's own` |
| Test browser check | `ob browser-check --profile test https://app.slack.com/client` |
| Test browser expect | `app\.slack\.com/client/T[A-Z0-9]+` |
<!-- ob:end generated -->

## Run (agent path)

The command center runs as the `command-center` service of the repo's one environment (`compose.env.yaml` at
the repo root), beside the other units' services. The service builds from `command-center/env/Dockerfile`,
makes the repo's own e2e fixture (`command-center/scripts/e2e/prepare_fixture.sh`: projects `demo` and
`plain` with `mock-global-claude-dir`'s sessions) and serves the web app on port 3400. Its Slack side connects to
the test Slack app only while the driver switches it on (`bash env/cc-slack on`, inside the container). The app's
two tokens and the Slack test user's member id are the project's pixie-env secrets `SLACK_APP_TOKEN`,
`SLACK_BOT_TOKEN` and `SLACK_TEST_USER_ID`, which the spec gives the service. The fixture makes the test user the
copy's owner, so the copy's direct messages are the test user's. From the worktree root:

```bash
pixie-env up --wait 1800                    # 2 to 6 min when only this service rebuilds; ends with the status, "command-center running (healthy)"
bash .claude/skills/run-command-center/drive.sh    # about 2 to 3 min with Slack; ends "run-command-center: driven; screenshots in ...", exit 0
pixie-env down "$(pixie-env status | awk 'NR==1{print $1}')" --wait 600   # only when no one else uses the environment
```

`drive.sh` first takes the test Slack app's turn for its whole run (`pixie-env lock slack-test-app`, shared by
every machine of the account, waited for up to 30 minutes). It reads the service's route from `pixie-env status`,
then checks the API with `curl`: `/api/version` answers the package version (`0.8.2`), `/api/auth/check` says the
sign-in is on, and `pixie-env secret list` names the three Slack secrets. It then checks both tokens belong to one app,
switches Slack off in any other environment's copy on that app, and switches this copy's Slack on, and off again
when it exits. `/api/chat/status` must say `connected` with the test app's bot within 90 s, and the copy's owner
must be the test user, never an owner of this machine's own command center. `/api/projects` answers 401 signed out
and lists `demo` and `plain` with the password as a bearer token. Then `shot.mjs` drives headless Chromium: the
sign-in page signed out, sign-in with the password, the projects page, the `demo` project, the fixture's `/init`
session, and a new chat on the project page that asks Claude Code "What is 17 times 23?" and waits for `391`.
Last, `slack.mjs` drives Slack as the test user, in Google Chrome from the test browser's saved sign-in
(`ob browser-state --profile test`): in the bot's direct messages it asks "How is the work going?" and waits for
the work overview the supervisor answers with. Each page is saved as a screenshot in
`$TMPDIR/run-command-center-shots/` (`signed-out`, `projects`, `project`, `session`, `new-session`, then
`slack-dm` and `slack-overview`). Read them.

Then the driver blocks two builds on a question: it writes two of ob's work records into the copy, each with an open
blocker whose question has the options Staging and A copy of production. The first build works in the session the
Slack step started, and the second in a session nobody has. `blocker.mjs` waits for each build's status message
(the supervisor posts it at its next snapshot, within a minute). The first build's blocker is answered from the status
dashboard: it clicks "Open status dashboard", finds the build's status message there (`slack-dashboard-cards`),
clicks Open on its blocker and Staging in the dialog on top, and closes the dialog, which must show the dashboard
again with the blocker "Resolving: you answered “Staging”" (`slack-dashboard-back`, `slack-dashboard-answered`). It then opens
Details and Dive in from the dashboard and closes each back to it (`slack-dashboard-details`,
`slack-dashboard-after-details`, `slack-dashboard-dive`, `slack-dashboard-after-dive`). The second build's blocker
is answered on its status message: Open, then Staging in the dialog. Each pick is screenshotted right after the
click, and one and ten seconds after it (`slack-blocker-1-now`, `slack-blocker-1-1s`, `slack-blocker-1-10s`, and
the same for `blocker-2`), and each status message after its dialog closes (`slack-blocker-1-card`, `slack-blocker-2-card`). The driver
then reads each status message's thread with the bot's token, finding the message by its build's id: the first must say "Delivered to the session", the
second that the pick couldn't reach its session. The first build's session must then have got exactly `Staging` as
its latest input, read from its transcript, and its status message must show the blocker as `Resolving: you answered “Staging”`.
The second build's blocker must show no answer.

Then the driver answers the first build's next blockers the other two ways. It rewrites the build's record to
clear the blocker the session was answered and open a new one. `replies.mjs` then sends words from the blocker's
dialog, and replies in the status message's thread, screenshotting each (`slack-blocker-1-dialog`,
`slack-blocker-1-thread`). After each, the session's latest input must be exactly those words, and the status
message must show them as the answer. The dialog's words must be recorded in `chat.db` as the owner's, which is how
the dive labels them. A last thread reply, "what else is running on this machine?", must get the supervisor's
answer in the thread and leave the session's input unchanged (`slack-blocker-1-ask`). Last, the driver restarts
the copy with `env/cc-slack on` and waits for a snapshot. The status message must still show the last answer. It
removes both records when it ends.

The password is the spec's `CCV_PASSWORD`, a fixed test value: the environment's routes are reached only
through this machine's gateway (`http://command-center.<env>.localhost:7480`). The new chat runs a real Claude
Code session inside the container, signed in with the project's stored `CLAUDE_CODE_OAUTH_TOKEN`.

To read the server's log: `pixie-env logs <env> --service command-center --tail 50`, which prints JSON with
a `lines` array.

### The app settings step

`bash .claude/skills/run-command-center/drive.sh --app-settings` drives the command center's own Slack CLI steps
in place of the web and blocker steps: pushing the Slack app's settings, and the login it asks the owner for when
the Slack CLI's login lapsed. It takes about 8 minutes, and ends "run-command-center: app settings driven", exit 0.
The image has the Slack CLI 4.14.0 on its PATH, and the copy's HOME (`/tmp/ccv/home`) holds the CLI's login.
`app-settings.sh` puts the copy where a lapsed login leaves a machine and restarts it. That state is the test app's
record in `<state dir>/slack-app/.slack/apps.dev.json`, a kept `manifest.sha256` that isn't the build's, and no
CLI login. Then it checks, in order:

1. One direct message asks for the login with a `/slackauthticket` ticket that lasts about 10 minutes, and two
   restarts post no second one.
2. `app-settings.mjs`, as the test user, replies a wrong code in its thread and gets a fresh ticket there. It sends
   that ticket's command, confirms it, reads the code from Slack's dialog and replies it. The copy answers
   "Signed in. Pushed the app settings: `/ob-status-e2e` works in Slack now."
3. The copy kept the build's manifest hash and removed `settings-wait.json`, and `slack manifest info --source
   remote` shows the test app with `/ob-status-e2e`.
4. With an app id that doesn't exist, one message says the push failed, with the CLI's error, and a restart adds none.
5. A later lapse gets a new message with a new ticket.
6. None of the replies in the login's thread reached the supervisor.
7. The test user asks for a new ticket in a new direct message. The supervisor posts one in that message's
   thread with its `chat_login` tool, and the code from it signs in and pushes.

Screenshots: `slack-app-settings-thread-wrong-code`, `slack-app-settings-thread-ticket`,
`slack-app-settings-thread`, `slack-app-settings-ask-supervisor`, `slack-app-settings-supervisor-ticket`,
`slack-app-settings-supervisor`. When it
ends it removes the app's record, so the copy asks nothing more. The step logs the CLI in to the test workspace
as the test user, who is a collaborator on the test app; it pushes the copy's own manifest to that app.

### The moved thread step

`bash .claude/skills/run-command-center/drive.sh --moved-thread` drives a ticket's thread after its build moved to a
new work record, in place of the web and blocker steps. It starts one session in the copy and writes two records of
one ticket for it: the first is delivered, then the second is in progress with an open blocker. The test user replies
in the ticket's thread, and the session's transcript must hold exactly those words. It then sets the thread's stored
root back to the first record, removes that record, restarts the copy, and replies again. It ends
"run-command-center: moved thread driven", exit 0. Screenshots: `slack-moved-thread`, `slack-moved-thread-restarted`.

### The Discord walk

`bash .claude/skills/run-command-center/drive-discord.sh` drives the same copy on Discord. It takes about 3 minutes
and ends "run-command-center: driven on Discord; screenshots in ...", exit 0. It needs three of the project's
pixie-env secrets: the test bot's token `DISCORD_BOT_TOKEN` (ob-test-bot), the test server's id
`DISCORD_TEST_GUILD_ID` (ob-test) and the test Discord user's id `DISCORD_TEST_USER_ID`, a separate account that
owns the copy, never the owner's own. The test browser holds that user's Discord sign-in
(`ob browser-login --profile test https://discord.com/login`).

The driver takes the test bot's turn for its whole run (`pixie-env lock discord-test-bot`), because Discord sends each
event to every connection of the bot. It switches any other copy on the bot off, and switches this copy to Discord
with `bash env/cc-discord on`, which serves the fixture's Discord settings (`config-discord.yaml`, channel `cc-e2e`).
It starts a real session from the web app and writes a build blocked on a question in that session. Then
`discord.mjs`, as the test user, runs `/ob-status` and opens the build from its menu, answers the blocker with Open 1
and Staging, opens Details, dives in and gets the session's reply in the private thread, and saves an effort of high
in Settings. Last, the driver checks the session got exactly "Staging". Discord shows a reply only the clicker sees
until the page reloads, so the screenshots are the record of those views.

## The supervisor's evals

The supervisor agent eval (`tests/command-center/supervisor-agent-eval/run.mjs`) runs the real supervisor agent
through a fake Slack and grades what it posts, which sessions it starts and what it sends them. It runs inside the
`command-center` service, where the repo sits at `/repo` with Claude Code signed in by the stored token:

```bash
E="$(pixie-env status | awk 'NR==1{print $1}')"
pixie-env exec "$E" command-center -- sh -c 'mkdir -p /tmp/evt && cd /repo && TMPDIR=/tmp/evt node tests/command-center/supervisor-agent-eval/run.mjs --samples 3'   # ends "PASS", exit 0; about a minute a case
```

`--only <case>` runs one case, and `--teeth` runs a stand-in agent that must print FAIL. The service rebuilds
when `tests/command-center/**` changes, so run `pixie-env up --wait 1800` after editing the eval.

## Gotchas

- **Without Claude Code in the image, every project page breaks.** The web app's `/api/feature-flags` answers 500
  with `ClaudeCodePathNotFoundError: Claude Code CLI not found in any location`, and a project page shows
  "Something went wrong". The workspace's `@anthropic-ai/claude-code` dependency doesn't help, since the
  workspace never runs its install script; the Dockerfile installs the pinned version globally.
- **A new session answers `/agent-sessions` with 500 for a moment** ("Session not found") until the command
  center has read its transcript, then 200. The driver counts these apart and prints
  `known race, not counted: N answers of 500 ...`; any other 500 fails the run.
- **The project page lists work from the supervisor's snapshot.** It shows the fixture's build GH-7 only once the
  supervisor, which runs while Slack is connected, has taken a snapshot; the driver waits up to 3 minutes for it. A
  session nobody tracks, such as the fixture's `/init` session, opens only by its URL.
- **The message box sends on Shift+Enter**, not Enter.
- **The app keeps a live connection open**, so Playwright's `networkidle` never comes: the driver waits for each
  page's own text instead.
- **The test Slack app is not the owner's own command center app.** It is one standing app in a test workspace,
  kept for test copies. Never store the tokens of the app the owner's sessions run as: two services on one app's
  Socket Mode connection share its events.
- **The copy is the test user's command center.** It posts in the test user's direct messages with the bot, so
  that conversation collects status cards and the supervisor's messages across runs.
- **One copy at a time on the test Slack app.** Slack hands each event to whichever copy is connected, so the driver
  holds the turn for its whole run and switches off any other copy connected to the same app. A copy built before `env/cc-slack` existed
  stays connected and fails the run: rebuild it with `pixie-env up` from its worktree, or `pixie-env sleep <env>`.
- **`pixie-env lock` needs envd with the lock command and the hosted service's lock**: an older `pixie-env` fails the
  run at its start saying so; update envd.
- **Slack treats Playwright's bundled Chromium as a bot**, so `slack.mjs` uses Google Chrome when the machine has it
  (`ob browser-state --profile test --channel`).
- **The environment is shared** with the other units' services; take it down only when nobody else is using it,
  and check `pixie-env ls`.

## Troubleshooting

- **Google Chrome aborts under a long `TMPDIR`** ("Socket path too long: .../SingletonSocket"), since its socket
  path goes over the Unix limit of about 100 characters. `slack.mjs` starts the browser with `TMPDIR=/tmp`.
- `SLACK_APP_TOKEN is not stored` (or `SLACK_BOT_TOKEN`, `SLACK_TEST_USER_ID`): the owner stores each in their own
  terminal, `pixie-env secret set <NAME>`, which asks for the value without showing it. Then `pixie-env up --wait 1800`.
- `the test Slack user is not signed in on this machine`, or `slack: the test user is signed out`: the owner signs
  the test user in with `ob browser-login --profile test https://app.slack.com`, never with their own account.
- `/api/chat/status says the copy is not connected to Slack`: the driver prints the server's log lines about
  Slack. `Serving without Slack: Error: secret env:SLACK_APP_TOKEN ... is not set` means the environment started
  before the secrets were stored: run `pixie-env up --wait 1800`. `[ChatBridge] Slack did not start: ...` names
  Slack's own error for a token it refused: store that token again.
- `no command-center route: is the environment up?`: the environment is down or was brought up from a spec
  without the service; run `pixie-env up --wait 1800`.
- `pixie-env status` shows `ready (behind)`: the worktree changed since the last up, so the environment serves
  older code; run `pixie-env up --wait 1800` again before driving.
- `project: ... shows NO "GH-7"` with `errors: 500 .../api/feature-flags`: Claude Code is missing in the
  image (see Gotchas).
