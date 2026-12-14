---
name: deploy-command-center
description: How a merged command center change ships and how to read which build each place runs. Use when asked to deploy, release, ship or update the command center, to check whether a change is out, or which build this machine's command center runs.
---
<!-- ob:generated from .ouroboros/profile.yaml units.command-center.deploy.check; ob skills sync rewrites this block -->
| Fact | Value |
| --- | --- |
| Call | `node ~/.pixie-relay/install/current/command-center/relay/dist/bin/command-center.js setup version --json` |
| Expect | `"running":\{"id":"[^"]+"\}.*"plugin_folder":"[^"]*/ob/[0-9a-f]{12}"` |
<!-- ob:end generated -->

## How a change ships

The command center ships inside the ob plugin; there is no release workflow and no GitHub release to read.
After a change to `command-center/` merges and ci passes on `main`, the bundles workflow
(`.github/workflows/bundles.yml`) rebuilds the bundle in `plugins/ouroboros/command-center/` and commits it to
`main`, which publishes it with the plugin, as the deploy-ob skill describes. A pull request carries no rebuilt bundle.

Each machine runs its own command center as the user service `pixie-relay` (launcher and web app on port
3400), from `~/.pixie-relay/install/current`, a copy of a plugin folder. Once Claude Code has installed the
new plugin (`claude plugin update ob@ouroboros`), ob's services hook at each session start runs
`command-center setup offer --from <plugin folder>`, which copies that folder into
`~/.pixie-relay/install/<version>/` and records it in `install/offers.json`. `command-center setup update`
then moves the service onto the newest offer, and back if it doesn't start; `/ob:command-center` and
`/ob:hello` offer it. With auto-update on, the hook and the `pixie-relay-update.timer` (every 30 minutes) do it
themselves, holding the update while the service has a turn open. A first install is
`/ob:hello`'s `install-from-plugin.sh`, which runs `setup install`.

## Read what each place runs

The deploy check above prints the running build (`running.id`) and the newest offer, whose `plugin_folder`
ends in the 12-character `main` commit Claude Code installed the plugin from. `state` is `current` when the
service runs the newest offer.

```bash
CC="node ${PIXIE_RELAY_STATE_DIR:-$HOME/.pixie-relay}/install/current/command-center/relay/dist/bin/command-center.js"
$CC setup version --json                 # installed.id, running.id, newest, state ("current" or an update offer), auto_update
$CC doctor --json                        # healthy, and each check: config, service, Slack login, app settings, viewer
```

`setup version` and `doctor` only read. Both answer in about a second. Whether a merged change has reached the
machine is the deploy-ob check: the installed plugin's commit against `main`.

## Gotchas

- **The install id is not a commit.** `setup version` names a build as `<hash>-<hash>`, such as
  `d36638d41aea3693-1cd719ce`. The commit is only in the offer's `plugin_folder`.
- **Published `command-center-<commit>` releases are left over.** CI published them until GH-982; nothing
  reads them now except a machine still on one, whose own updater moves it onto plugin offers.
- **Never restart `pixie-relay` to "deploy"**: it kills every session it runs, including the one restarting it.
  Read `~/.pixie-relay/runner.pids` first and stop if it lists any process.
