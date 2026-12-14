# CI on every unit, every pull request, every push to dev and main

Superseded on 2026-12-14: the owner closed the dev and main release flow (pull request #49) for trunk-based
deployment on main. Pull request #53 carries this workflow with pushes to main only, and pull request #55 holds the
test and lint fixes its ob job needs. What follows about dev and the bundle check no longer applies.

The repository is public, so GitHub's standard runners cost nothing. CI no longer saves minutes: it runs every
unit's checks that fit a hosted runner, every time. This replaces CI-R1 and GH-16-D1, which held CI to pull
requests into main while the repository was private and its Actions minutes ran short.

## When the ci workflow runs

- On every pull request, whatever its base, drafts included, on open, reopen and each push.
- On every push to dev and to main, so each merge is checked on the commit it made.
- By hand, from the Actions tab or `gh workflow run ci --ref <branch>`.

A newer push to a pull request cancels that pull request's older run. Runs on pushes to dev and main are never
cancelled, so each merge keeps its result.

No job skips its checks because the pull request changed none of the unit's files. The changes job and its
`tested` flag go: a skipped suite proves nothing, and the minutes it saved are free now.

## The jobs

| Job | Unit | Checks |
| --- | --- | --- |
| `unit` | envd, env-spec, verify | bundle check (see below), back-merge test, open boundary, build, typecheck, vitest |
| `docker-e2e` | envd | the image API suite on Docker, as before |
| `ob` | ob-cli, ob-engine, the plugin | typecheck, vitest for both packages, `tests/ouroboros/run-all.sh` (skills lint and its teeth, `claude plugin validate --strict`, the hermetic suites) |
| `command-center` | command center and its relay | build, oxlint, oxfmt check, typecheck, vitest |

`unit` and `docker-e2e` keep their names, because main's ruleset requires them by name. Within the `ob` and
`command-center` jobs every check step runs even after an earlier one fails, so one run shows every break.

## The bundle check runs only toward main

The committed bundles in `plugins/ouroboros/bin` and `plugins/ouroboros/command-center` must match their sources in
what users install, which is main. On dev they lag the sources by design: a pull request into dev carries only
sources, and the bundles workflow commits rebuilt bundles after the merge. So the bundle check runs on a pull
request into main, a push to main and a by-hand run, and is skipped elsewhere. Without that, every push to dev
that changed a bundled source would fail CI until the bundles workflow caught up.

## Out of CI

Suites that start real Claude Code sessions or need the owner's secrets stay out: `tests/ouroboros/evals.sh`,
`tests/ouroboros/e2e`, the verify extension's hosted environment, and the supervisor evals.

## What the owner may change

main's ruleset requires `unit` and `docker-e2e`. Adding `ob` and `command-center` to its required checks makes
main take only releases whose ob and command center checks pass. That is the owner's setting, left as it is.
