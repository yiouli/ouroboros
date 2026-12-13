---
name: source-control
description: Reach this project's repository on GitHub with the access ob needs. Use when asked to push, open or review a pull request, merge, or check repo access.
---
<!-- ob:generated from .ouroboros/profile.yaml source_control.check; ob skills sync rewrites this block -->
| Fact | Value |
| --- | --- |
| Call | `gh repo view yiouli/ouroboros --json viewerPermission` |
| Expect | `WRITE\|MAINTAIN\|ADMIN` |
<!-- ob:end generated -->

## Work with the repository

The repository is `yiouli/ouroboros` on GitHub. Its trunk is `dev`: agents branch from `dev`, and every pull
request targets it unless it stacks on another open one. Only the owner merges into `main`, which the plugin ships
from, by hand on GitHub. To release, an agent opens a pull request from `dev` into `main` and asks the owner to
merge it. A Claude Code hook on the owner's machine (`~/.claude/hooks/ouroboros-main-guard.mjs`) refuses an agent's
merge or push into `main`. ob refuses an agent's pull request with any other base than `dev`, except a stacked one or
a release from `dev`. Merge a release with a merge commit: after each push to `main`, the back-merge workflow
(`.github/workflows/back-merge.yml`) merges `main` back into `dev`, and a squashed release makes that merge
conflict-prone.

CI (`.github/workflows/ci.yml`) runs on a pull request into `main` when it is opened ready, marked ready, or
pushed to. GitHub refuses a merge into `main` until that pull request's `unit` and `docker-e2e` checks pass; a run
started by hand with `gh workflow run` doesn't count. A pull request into `dev`, a draft or a stacked pull request
runs nothing. CI's `unit` job fails when the committed bundles don't match the sources. The bundles workflow
rebuilds them after each merge into `dev` and commits them to `dev` with a deploy key, so CI runs on that commit
in an open release pull request; nothing else commits to `main`.

**Check access** with the call above. It prints `{"viewerPermission":"ADMIN"}` for the owner.

**Commits.** No commit-lint config or commit hook is tracked, so nothing enforces a form. Most of the last
100 subjects follow `type(scope): subject` in the imperative, with these types, most used first: `docs`,
`feat`, `fix`, `chore`, `test`. The scope names the unit or skill, such as `ob-cli`, `envd`, `run-ob` or
`ob-hello`. Subjects run up to about 130 characters; keep a new one under 100. A ticket id is optional
(about half the subjects carry `GH-<n>` or `#<n>`).

**Branches.** A short kebab-case topic name, such as `run-ob-redact` or `envd-secret-paste`. A stack of
pull requests for one ticket uses `gh-<n>/<step>`, such as `gh-885/i2-bundle`.

**Merging.** The repo allows merge commits, squash and rebase. The team merges with a merge commit: every
one of the last 100 merges on `main` reads "Merge pull request #<n> from yiouli/<branch>". A pull request
that fixes a ticket says `Closes #<n>` in its body.

```bash
gh pr list --state merged -L 12 --json number,headRefName,title
gh repo view --json squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed
```

**Formatting.** Only `command-center` has a formatter (oxfmt, `command-center/.oxfmtrc.json`); its
commands are in the `check-command-center` skill. No other package has one.

**Path to package.** The repo is a pnpm workspace (`pnpm-workspace.yaml`): a changed file belongs to the
package whose `package.json` is nearest above it, under `packages/<name>/`, `command-center/`,
`command-center/relay/` or `tests/ouroboros/skills/z-source-control-review/value/`. The plugin's files
under `plugins/ouroboros/` belong to no package; they ship as the `ob` unit.

## Gotchas

- **Other sessions share this machine and this repo.** Work in a worktree of your own, never on `dev` or `main` in
  the main checkout.
- **Stacked pull requests** have a base other than `dev`, and CI doesn't run on them.

## Troubleshooting
