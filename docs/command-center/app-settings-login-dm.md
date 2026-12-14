# The command center pushes waiting app settings, and asks for a Slack login in the owner's DMs

## Problem

The launcher pushes the Slack app's manifest only when a launch goes through `slack run`. When the Slack CLI's
login has lapsed, that launch fails. The launcher then writes `settings-wait.json` and starts every later launch
directly, without the manifest. Nobody hears of it. On magicbox, `/ob-status-magicbox` stayed missing from
2026-12-14 05:05 UTC until the owner asked why.

## What the owner sees

1. The command center starts with app settings waiting. It pushes them itself. When that works, the owner hears
   nothing, and the status command is in Slack.
2. When the push fails because the Slack CLI's login lapsed, one DM arrives:

   > This machine's Slack app settings couldn't be updated: the Slack CLI's login on magicbox has lapsed, so
   > `/ob-status-magicbox` isn't in Slack yet. Send `/slackauthticket abc123` in any Slack message box, then
   > reply in this thread with the code Slack sends back.

3. The owner replies in the thread with the code. The command center finishes the login and pushes the settings.
   It answers in the thread: "Signed in and pushed the app settings: `/ob-status-magicbox` works now." When the
   push still fails, it says so with the Slack CLI's error.
4. A code Slack rejects, or an expired ticket, gets "That code wasn't accepted" and a fresh
   `/slackauthticket …` in the same thread.
5. A push that fails for another reason gets one DM with the Slack CLI's error, and no ticket.

## No spam, every time

`<state dir>/app-settings-login.json` keeps `{ manifest_sha256, thread, kind: "login" | "failed", ticket }`
for the open DM. A restart or a launcher retry with the same manifest waiting tries the push again quietly. It
posts in the thread only when that push works. The file goes once the push works. A new manifest, or a later lapse
after a success, finds no file for it and gets a new DM.

## Parts

- `relay/src/launch/appSettingsLogin.ts`, a new module: `AppSettingsLogin` with `check()` and `reply(message)`.
  It decides whether settings wait: the kept hash differs from the build's manifest hash, and the Slack CLI recorded
  an app for the team, which a manual setup lacks. It runs `slack manifest sync --manifest-source local --app <id>` in
  `<state dir>/slack-app`. The existing `login()` step gives the ticket (`fresh`) and completes the login with the
  code. A login failure is told apart by the pattern `launchFailure.ts` already uses.
- `keptTokens.ts`: `keepAppliedManifest(stateDir, manifest)` writes `manifest.sha256` and removes
  `settings-wait.json`. `saveLaunchTokens` uses it.
- `setup/slack-cli.ts`: `slack()` takes a working folder.
- `ChatBridge.ts`: at each Slack connection it calls `check()`. A direct message in the login thread goes to
  `reply()` and not to the supervisor.

## Not covered

A manifest that adds bot scopes still needs the app reinstalled. The push updates the settings, and the next start
through `slack run` installs it. A command center set up by hand has no Slack CLI app, so it is left alone.
