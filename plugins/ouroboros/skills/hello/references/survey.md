# The survey: finding the units

A unit is what the repo ships on its own: an app, a service, a plugin, a command-line tool or a published
library. Its settings live under `units.<name>`, and its `paths` say which files belong to it.

## Finding the units

A unit is what ships on its own. Find each one from:

- a folder's Dockerfile, compose file or platform file (`fly.toml`, `vercel.json`, `netlify.toml`,
  `railway.json`, `wrangler.toml`, `app.yaml`);
- a release or publish workflow in `.github/workflows/`, and the folder it builds;
- a plugin manifest (`.claude-plugin/plugin.json`) that the repo's marketplace file
  (`.claude-plugin/marketplace.json`) lists;
- a published package manifest that a publish workflow ships (`package.json`, `pyproject.toml`, a
  gemspec, `Cargo.toml`), and the folder it sits in;
- a service unit (a `*.service` file, a launchd plist) and the folder whose program it starts.

A package manifest's publish settings alone (`publishConfig`, a `bin` table, `private: false`) don't make a
unit. Ignore files under a `test`, `tests`, `fixtures`, `examples`, `prototype` or `spike` folder.

A workspace package that ships nothing by itself (listed in `pnpm-workspace.yaml`, `package.json`
`workspaces`, `go.work`, a Cargo workspace, or a `uv` or Poetry workspace) joins the paths of the first
unit whose build depends on it. A workspace package that nothing ships and no unit depends on belongs to
no unit: list it in the close as not set up.

A repo whose root ships the only thing it builds is one unit, named after the project, whatever its
language or layout: as its README title or its module names it, never after a checkout folder that names
only a version, such as `v2` for `miniflux/v2`.

| Setting | Where to look |
| --- | --- |
| `units.<name>` | A short name in lowercase letters, digits and dashes, from the unit's folder or what its README calls it. |
| `units.<name>.paths` | The unit's folder as a glob (`relay/**`), with the folders of the workspace packages that join it. A path belongs to the first unit whose globs match, so list a nested unit before the unit around it. |

## Which activities apply to a unit

Read them from the same files that found the unit:

- Checks always;
- Run when the unit runs as a program: a service, an app, a worker, a command-line tool or a plugin, not
  a library alone;
- Deploy when a deploy job, a release or publish workflow, a platform file or a service unit ships it;
- Observe when it runs where others use it: a deployed service or a service unit.

An activity that doesn't apply is `not needed` in the lane's return and in the status tables, and is not
offered at the unit's activities question.

## The project's own launch

For each unit with Run, note whether the repo launches it its own way, which the unit uses when the
engineer picks this machine for heavy work: a compose file whose services run the unit, a `make dev` or `make run` target, a `dev` or
`start` script in its manifest, a Tilt or Skaffold file, or a workflow that makes a preview environment.
A test-only compose file, or a Dockerfile with no command to run it, is not a launch.

## The project's own checks

For each unit with Checks, note how the team already checks it: the CI job that runs its lint, type check
and tests (a workflow job whose steps run them for the unit's paths), and the check commands the repo
configures (a `check`, `lint`, `typecheck` or `test` script or target, a pre-commit config), which the
unit's lane runs in the place the engineer picked. A check is anything the repo runs to find a problem
without starting the unit, whatever its script is called. A run that starts the unit, such as an
end-to-end suite or an eval, is not a check (`lanes.md`, What counts as a check).

## How to judge

- A command CI runs beats one a doc mentions, and a doc beats a config file alone.
- A task-runner target CI calls (`make test`) beats the raw command behind it (`go test ./...`), because
  the target is what the team maintains.
- Sources that disagree make a question, never a silent pick.
- Never run a command to find out in round one; read files, git history and `gh repo view`.
