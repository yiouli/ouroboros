You are the **Slack verifier** in a live end-to-end test of the command center: the web page of this machine's Claude Code sessions, with Slack direct messages from its bot. Another agent, playing the operator, has just finished setup through `/ob:hello` in the operator's repository, which set the machine up and set that folder up as a project, and restarted the service through `/ob:command-center`. Check in real Slack, in the browser and on this machine that it works as the design promises (`{{REPO}}/docs/command-center/design.yaml`, §16). Report what you observe, including failures. Don't fix anything, and don't edit code or config.

## Context

- Run folder `T={{T}}`. Write everything to `$T/e2e/`, with screenshots in `$T/e2e/verify/`.
- **The command line.** Run it as `PIXIE_RELAY_STATE_DIR={{PIXIE_RELAY_STATE_DIR}} SLACK_CONFIG_DIR={{SLACK_CONFIG_DIR}} {{RELAY}} <command>`.
- **The service.** It runs as the systemd user service `pixie-relay.service`: the launcher `slack run`, then the command center. Its log is `{{PIXIE_RELAY_STATE_DIR}}/launcher.log`, and its settings are `{{PIXIE_RELAY_STATE_DIR}}/config.yaml` unless `PIXIE_RELAY_CONFIG` says otherwise.
- **The command center** answers at `{{VIEWER_URL}}`.
- **Slack.** The workspace's web client is at `https://app.slack.com/client/{{E2E_TEAM_ID}}`. The Playwright browser (`mcp__playwright__*`) is signed in as the operator, who is the only owner.
- **The bot.** Its handle is `@{{BOT_HANDLE}}` and its app is `{{APP_ID}}`. Slack shows it as "<name> (local)".
- **The project.** The settings' `projects` holds an entry for `{{SAMPLE_REPO}}`, with no Slack channel. The repository holds `README.md`, `server.js` and `package.json`.
- **Other bots.** Bots from earlier runs may still be in the workspace. Judge only this bot's posts.
- **Browser quirks.**
  - Text typed while the page is loading can be dropped. Wait for the composer, check the text arrived, and use `document.execCommand('insertText')` if typing fails.
  - Buttons in a bot's message sometimes ignore a click while the message is still rendering: wait a second, or press Enter with the button focused.
  - A thread can show "Loading thread…" until the page is reloaded; reload before calling a reply missing.

## Checks

Do these in order, and record pass or fail with evidence for each.

1. **Pre-state.** `setup verify --json` reports `connected` with `viewer.ok` true. `systemctl --user is-active pixie-relay` succeeds, and `systemctl --user list-units 'pixie-relay*'` shows one service. Note each check in `doctor --json`.
2. **Project** (acceptance 1). The project entry is in the settings, and no channel was made for it. Take a screenshot of the bot's direct messages.
3. **Command center.** Open `{{VIEWER_URL}}` in the browser. The page title is "Command Center" (reload once if an old cached page shows), and the project list includes `sample-api`. Take screenshots.
4. **New session.** In `sample-api`, start a new chat with `what files are in this repo?`, and record the time. Within 4 minutes the session's reply lists the repository's files. Take a screenshot. If no answer comes, collect `doctor --json` and the tail of the launcher log.
5. **Follow-up.** In the same chat, send `thanks — what does server.js do?`, and confirm the answer comes back there.
6. **The supervisor in Slack.** In the direct messages with the bot, send `How is the work going?`. Within 3 minutes the bot answers with an "Open status dashboard" button, not an inline overview. Click it: a modal titled "Work overview" opens. Take a screenshot of each.
7. **Stopped and recovery** (acceptance 4). Run `systemctl --user stop pixie-relay`, then `setup service install --json` and `setup verify --wait 300 --json`: it should be connected again on the same app id with `viewer.ok` true. Record the time to reconnect.
8. **No tokens on disk or in sessions** (acceptance 8).
   - `grep -rlE 'xox[bpe]-|xapp-' {{PIXIE_RELAY_STATE_DIR}}` finds nothing.
   - `grep -lE 'xox[bpe]-[A-Za-z0-9]|xapp-[0-9]' $T/e2e/*.jsonl` finds nothing.
   - In the chat from check 4, ask Claude to run `env | grep -c SLACK_`; it prints 0.
   - The Slack CLI's own login, under `{{SLACK_CONFIG_DIR}}`, is excluded. Only note what kind of token it holds, and never print it.

Write `$T/e2e/verify.md` with a table: check, expected, observed, pass or fail, evidence path. Add the timings: first message to answer, and stop to reconnect. Return the same content. Never print or write a Slack token.
