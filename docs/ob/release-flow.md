# The trunk and the release branch

**Replaced on 2026-12-14 by `trunk-cd.md`**: `main` is the only trunk, `dev` is deleted, and every merge to `main` deploys once CI passes. Pull request #49, which built this flow, was closed unmerged.

`dev` is the trunk: every build branches from it and every pull request targets it, unless it stacks on another
open one. `main` is the release branch: only the owner merges into it, by a pull request from `dev`, and users
install the plugin from it. CI runs on that release pull request.

## Nothing reaches main but a release

- **Bundles are rebuilt on dev.** `.github/workflows/bundles.yml` runs on a push to `dev` that changes a bundle's
  sources, rebuilds every bundle, and commits the result to the branch it runs on, with the deploy key so that
  the commit starts the release pull request's CI. It never runs on `main`. Dispatched by hand on any other
  branch, it refreshes that branch's bundles.
- **CI checks the bundles.** `ci.yml`'s `unit` job runs every package's `bundle:check`, which rebuilds into a
  temporary folder and fails when the committed bundle differs. A release pull request whose bundles lag its
  sources can't merge, so what the owner merges is what users install.
- **Main is merged back into dev after each release.** `.github/workflows/back-merge.yml` runs on each push to
  `main` and runs `scripts/back-merge.sh`: it merges `origin/main` into `dev` and pushes `dev`. A conflict fails
  the run and pushes nothing, which the owner sees as a failed run. Release pull requests should merge with a
  merge commit: a squash leaves `dev` without `main`'s commit, so each later release diffs against an older base.

## ob holds the trunk in code

- **work_start makes the build's worktree.** A build's `work_start` (not a setup's) reads
  `source_control.trunk`, fetches it, and runs `git worktree add <repo>-<record id> -b ob/<record id>
  origin/<trunk>` beside the main checkout. It records the path and branch on the work record and returns them;
  a second call returns the same pair. A repository with no `origin` remote, or a trunk the remote lacks, gets an
  error naming what is missing.
- **The pull-request base guard.** ob's PreToolUse hook `pr-base` reads each `gh pr create`, `gh pr edit --base`,
  `gh api …/pulls` call with a `base` field, and GitHub MCP pull-request tool. It lets a base through when it is
  the trunk, when the head is the trunk (a release), or when the base is the head of an open pull request whose
  chain of bases reaches the trunk (a stack, looked up with `gh pr list`). A missing `--base` is the remote's
  default branch, from `origin/HEAD`. A call for another repository than the profile's passes. Everything else is
  refused, with the trunk named. The hook only blocks where it can tell; like ob's other hooks, an unexpected
  failure lets the call through.
