# Trunk-based on main, deployed on every merge

Replaces the dev/main release flow (`release-flow.md`, pull request #49, closed). The repository is public, so
GitHub's standard runners cost nothing, and a separate trunk only bought drift, back-merges and release pull
requests.

## The trunk

- `main` is the only long-lived branch. `source_control.trunk` in `.ouroboros/profile.yaml` is `main`: every
  build branches from it and every pull request targets it, unless it stacks on another open one.
- `dev` goes away. This build's branch is cut from `origin/dev`, which already holds all of `main`, so its pull
  request into `main` carries everything `dev` had. Once it merges, `dev` is deleted on GitHub. Open pull
  requests into `dev` are retargeted to `main` first.

## CI catches more

`.github/workflows/ci.yml` runs on every pull request (any base, drafts too), every push to `main`, and by hand.
Nothing is skipped by path: a free run is cheaper than a missed break. A newer push to a pull request cancels
its older run; every push to `main` keeps its own run, because it gates a deploy.

| Job | What it checks |
| --- | --- |
| `unit` | the open boundary; envd, env-spec and verify: build, type check, unit tests |
| `docker-e2e` | envd's image API on the local builder |
| `ob` | ob-cli and ob-engine: type check, unit tests; every bundle builds and runs with no `node_modules`; the plugin's lint, validation and hermetic suites (`tests/ouroboros/run-all.sh`) |
| `command-center` | the command center and its relay: build, lint, format, type check, unit tests |

The bundle step rebuilds the bundles in the checkout and then runs `bundle:check`, so it proves they build and
run standalone without asking a pull request to carry rebuilt bundles. The graded evals start real Claude Code
sessions and stay out of CI.

main's ruleset requires all four jobs. Checks that fail on the trunk today (ob-cli tests, the plugin harness,
the command center's lint and format) are fixed in the same work, since a check that is always red catches
nothing.

## Every merge deploys, once CI passes

Deploying ob and the command center means committing rebuilt bundles to `main`, which the plugin marketplace
serves. `.github/workflows/bundles.yml` now starts on `workflow_run` of `ci` completing on `main`, and only when
that run passed:

1. It checks out the commit ci tested (`workflow_run.head_sha`), rebuilds every bundle and checks they run
   standalone. Up-to-date bundles push nothing.
2. It pushes `chore(bundles): rebuild from <sha>` on top of that commit, with the deploy key that main's ruleset
   lets through. When `main` has moved past the tested commit the push is refused, and the run stops: the newer
   commit's own ci run deploys it, so a deploy never ships sources ci has not passed or overwrites newer bundles.

The rebuild commit starts ci again (a deploy-key push starts workflows); that run finds the bundles current, so
the chain ends there. A red ci on `main` holds every deploy until a fix merges.

## Left out

- A merge queue would test each merge against the latest `main` before it lands, but GitHub offers it only to
  organization-owned repositories. The push-to-main run, gating the deploy, catches a break two pull requests
  make together.
- Requiring branches to be up to date before merge (the ruleset's strict policy) would make every agent rebase
  after each merge; the gated deploy covers the same risk.
