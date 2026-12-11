# Where heavy work happens

The project's heavy work is building its units, running them and checking them. The engineer picks one
place for all of it in the `heavy-work` question: this machine, or the cloud on Pixie's hosted service.
The pick holds for every unit of the repo. The main session runs the picked option's step and check in
round one, and each unit's lane then writes and proves the launch for that place, and places each check
by its cost (`lanes.md`, Each check's place): with Pixie picked, a heavy check runs there and a light one here. In the table, `envd.*`, `pixie.*` and `docker.*` are machine facts (`scripts/machine.sh`,
read before round one and again after each round-one step that changes them).

| Option | Round-one step and check | A unit's launch (`units.<unit>.run.launch`) | A unit's checks |
| --- | --- | --- | --- |
| On this machine | Nothing for a unit the repo launches its own way (`survey.md`, The project's own launch). A unit with Run and no launch of its own runs in local Docker: `ob tools ensure envd` when `envd.current` is false. When Docker is missing or the user can't reach it (`docker.answers` false), a `sign-in` menu with the platform's install or `sudo usermod -aG docker $USER` step, Done and Skip. A new group membership reaches neither this session nor envd's service until the engineer logs in again, so after `usermod` the check runs `sg docker -c "docker info"`; with it failing, the unit is parked with "log out and in again" as its step. Then `pixie-env doctor` passes its Docker and Compose lines | The project's own command, as the repo gives it, when it has one. Otherwise `pixie-env up --project <project>-<unit> --wait 1800`, on the unit's own spec, `--runtime local-compose` | The check commands as the repo gives them, the whole and the one-file forms, run here. A whole one waits its turn through `ob queue run` |
| In the cloud, on Pixie | `ob tools ensure envd` when `envd.current` is false, always before `connect`. `pixie-env connect <address>` unless `envd.control` already names it, then `ob envd restart`. The `pixie-sign-in` menu unless `pixie-env ls` already exits 0. Then `pixie-env ls` exits 0 | `pixie-env up --wait 1800`, on the repo's one spec at its root | A light check runs on this machine, as in the row above. A heavy check's command is the launch, then the check run with `pixie-env exec` in the unit's service, the environment named as the unit's run driver names it. Its one-file form is the same launch and `pixie-env exec`, running the one-file or one-package command. The environment's lifecycle is Run's: a check does what the unit's run skill does about leaving it up or taking it down, nothing more. A unit with Checks and no Run still gets a service in the spec to run its checks in, which its lane returns in `envChanges` |

A failed check after its step is repaired once, by showing the step again. Then the units are parked for
round two, with the check's output as the reason; they are never moved to the other place unasked. "Use
this machine instead" at the Pixie sign-in is the engineer's own change of place, and every unit follows it.

**One place for the whole repo.** Pixie's service reads one spec, `compose.env.yaml` at the repo root, for
every environment of the repo, so every unit there runs in the same environment, from the same file. No
question asks which cloud, which machines or whose account that environment uses: the Pixie platform holds
those settings. Checks never run as a CI job in place of a run here: CI is where the team's own pipeline
runs them after a push, and the `check-` skill may say so in one line.
