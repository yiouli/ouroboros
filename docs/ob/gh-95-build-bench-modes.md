# build-bench: configurable comparison modes on sized hosted environments (GH-95)

build-bench compares ways of building on its 20 v2 issues. This design adds gstack, superpowers and gsd-core to
plain Claude Code and /ob:build, keeps the list of ways in one file the owner can edit, and runs every case in a
hosted environment big enough for it, at the same time.

## The modes file

`tests/ouroboros/build-bench/modes.json` holds one entry per mode. The driver reads it and has no mode written into
its code. An entry may hold:

| Field | What the driver does with it |
|---|---|
| `steps` | Messages sent in order. The first starts the session; each next one goes once the judge calls the last one done. |
| `toolkit` | `{ repo, commit, into }`: the repo is fetched at that commit into `into`, by default `{work}/toolkit`. `{ npm, version }` only records what the install steps install. |
| `install` | Shell steps run before the session, in the case's HOME, through the case's proxy. A failed step ends the case as an error. |
| `plugin_dirs` | Passed to Claude Code as `--plugin-dir`. `{ob_plugin}` marks the ob mode, whose state and lanes the run follows. |
| `env`, `path` | Added to the session's environment, with `path` placed in front of PATH. |

Placeholders: `{issue}` (the task text), `{issue_file}`, `{home}`, `{work}`, `{toolkit}`, `{ob_plugin}`.
`--mode <id>` picks an entry; `result.json` records the mode and its toolkit.

| Mode | Toolkit, pinned on 2026-12-18 | How the session builds |
|---|---|---|
| plain | none | The issue text. |
| ob | this worktree's plugin | `/ob:build <issue>`. |
| gstack | garrytan/gstack `b0e55c7`, setup with its browser | `/office-hours <issue>`, `/autoplan`, "Approve the plan. Build it.", `/review`, `/qa`. `/gstack-ship` needs a GitHub remote, so it is left out. Runs before 2026-12-22 used setup `--no-browser` and had no `/qa` step. `GSTACK_SESSION_KIND=spawned` makes its skills take the recommended option. |
| superpowers | obra/superpowers `522986d`, as a plugin | "Use the superpowers:brainstorming skill to design and then build this issue". Its skills chain on to planning, building and review. |
| gsd-core | `@opengsd/gsd-core@1.25.0`, npm installer `--claude --global` | `/gsd-new-project --auto @<issue file>`, then `/gsd-autonomous`. |

The task text, the proxy, the "your recommendation" answers and the Sonnet judge stay as in the baseline. Each
toolkit installs from GitHub or npm, which the proxy lets through; the case's own repository stays refused.

## Sized environments, one per case

`tests/ouroboros/hosted/run.mjs` gains these options:

- `--cpus`, `--memory-gb` and `--disk-gb` bring environments up from a copy of the worktree, with uncommitted edits,
  whose `compose.env.yaml` claims that size. The project's other environments keep 4 vCPUs. The copy is removed at
  the end of the run.
- `--env-per-case` gives each case its own environment, named after `--envs`, brought up when the case starts and
  taken down once its results are copied out. An environment that fails part way is taken down too. `--parallel`
  caps how many are up at once.
- `--services ob` starts only the `ob` service.

build-bench runs with 8 vCPUs, 32 GB of memory and 100 GB of disk: the service gives an m7i-flex.2xlarge. One case per
environment avoids the earlier full disks and overloaded machines when many cases shared one. Four runners, one per
mode, run at the same time.

The hosted service's max plan caps this: at most 10 environments at once, and at most 32 GB of memory each, so
8 vCPUs and 32 GB is the largest environment it allows. Larger shared environments are therefore not possible, and
80 cases can't all run at once. The runners share the 10 slots instead. A runner refused at the limit holds its case,
starts no environment for 3 minutes, and tries again, so every mode keeps running while slots free up. A raised plan
limit lets the same command run more cases at once, with no change to the runner.

The service also puts an environment to sleep after 15 idle minutes, and the project can't raise that. A session
that runs for hours without a runner call counts as idle, so each runner extends its running environments every
10 minutes. A runner can be stopped and replaced part way: `--attach <case>@<env>` hands a running case to the new
runner, which polls, copies out and takes it down as its own.

## Grading and comparison

`grade.mjs` grades each run folder as before. `compare.mjs <mode>=<folders>...` builds one table from the graded
folders: per mode, issues resolved, mean coverage of the asked checklist items, minutes, lines changed and replies,
and then each case. For a case found in several of a mode's folders, the last folder named wins. That is how
assistant-ui-9217's plain rerun replaces the lost run, and how ob's earlier vitest-11915 run joins the 19 new ones.

## Browser

Every mode has a working browser (BB-R10). The hosted environment's setup installs Google Chrome and certutil. Each case trusts the proxy's CA in Chrome's own certificate store in the case's HOME, and its browser goes through the case's proxy: Playwright MCP by `PLAYWRIGHT_MCP_PROXY_SERVER`, gstack's browse by `HTTPS_PROXY`. ob's test browser starts with an empty saved sign-in, since a case's apps run locally. Runs before 2026-12-22 had no browser: four /ob:build runs tried one and could not start it, and gstack ran without `/qa`.
