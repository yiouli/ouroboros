---
name: deploy-ob
description: How a merged change to ob (the Ouroboros Claude Code plugin in plugins/ouroboros, with the ob and ob-engine bundles) ships, and how to read which ob version this machine runs against what main publishes. Use when asked to deploy, release, ship, publish or update the ob plugin, or whether a merged ob change is live.
---
<!-- ob:generated from .ouroboros/profile.yaml units.ob.deploy.check; ob skills sync rewrites this block -->
| Fact | Value |
| --- | --- |
| Call | `claude plugin list --json \| node -e 'for (const p of JSON.parse(require("fs").readFileSync(0, "utf8"))) if (p.id === "ob@ouroboros" && p.scope === "user") console.log("installed", p.id, p.version)' && git ls-remote https://github.com/yiouli/ouroboros.git refs/heads/main` |
| Expect | `^installed ob@ouroboros [0-9a-f]{12}$` |
<!-- ob:end generated -->

## How a change ships

Every merge into `main` deploys. The plugin's marketplace is this repo itself (`.claude-plugin/marketplace.json`,
source `./plugins/ouroboros`), which Claude Code reads from GitHub at `yiouli/ouroboros@main`. Each machine runs
the change once it updates:

- The bundles ship as committed files, and rebuilding them is the deploy. When ci passes on the push to `main`,
  the bundles workflow (`.github/workflows/bundles.yml`) rebuilds `plugins/ouroboros/bin/ob`, `bin/ob-engine` and
  the other bundles from the commit ci tested and commits them to `main`, about 15 minutes after the merge; a
  change to `packages/ob-cli/src` or `packages/ouroboros-engine/src` is live from that commit. A red ci on `main`
  holds every deploy until a fix merges. A PR carries no rebuilt bundles.
- A machine picks it up with `claude plugin marketplace update ouroboros`, then
  `claude plugin update ob@ouroboros`, then a restart of each Claude Code session (the update says "restart
  required to apply"). Sessions started before the update keep the plugin they loaded.

## Read what runs (agent path)

The deploy check above prints two lines, in about a second:

```
installed ob@ouroboros db3056215083
ef7bca25d1b665061a4a18957e61b407f11e8433	refs/heads/main
```

The first is the user-scope install on this machine, whose version is the first 12 characters of the `main`
commit it was installed from. The second is the commit `main` publishes now. When the first is a prefix of the
second, this machine runs the latest ob; otherwise, after `git fetch origin main`,
`git log --oneline <installed>..origin/main -- plugins/ouroboros` lists the changes it lacks.

## Gotchas

- **`claude plugin list --json` holds one entry per install scope and project**, dozens on this machine (a
  `local` entry for each worktree a session enabled it in), and every one shows `enabled: false` when read from
  outside that project. The check reads only the `user` scope, the install every repo falls back to.
- **The plugin cache lags `main`** until someone runs the two update commands: a merged change is not on this
  machine by itself.
- **A merged change with no `chore(bundles): rebuild from <sha>` commit after it** is not in the bundles yet:
  `gh run list -w ci -b main` and `gh run list -w bundles` show whether ci failed on that commit, or the deploy
  is pending or failed. A deploy that finds `main` has moved on stops and leaves it to the newer commit's run.
