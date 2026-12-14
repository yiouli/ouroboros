# Eval results saved in GitHub (GH-52)

## Problem

Eval runs keep their results only in `~/.cache` on the machine that started them. Someone has been copying finished runs into the private repo `yiouli/ob-eval-results` by hand since 2026-12-01. Runs nobody copied are lost to every other machine. Early local build-bench runs also left 6 GB of repo checkouts on the devbox.

Requirements: OB-R1 (every run's results are saved in GitHub), OB-R2 (they also stay in `~/.cache`), OB-R3 (the machine that starts an eval keeps only results).

## Where the results go

They go to `yiouli/ob-eval-results`, the private repo the hand-copied runs already use, in its existing layout:

- `<eval>/runs/<run>/<case>/` for hello-bench, build-bench and hello-build, where `<run>` is the run folder's name in `~/.cache/ob-<eval>/runs/`;
- `evals/<target>/<time>/` for the graded evals that `tests/ouroboros/evals.sh` runs.

A repo of its own keeps transcripts of other projects' code out of the public `yiouli/ouroboros`. Releases and LFS were not chosen, because a file in them can't be read in GitHub's browser the way the hand-copied runs are read today.

`OB_EVAL_RESULTS_REPO` names another repo, for tests. `OB_EVAL_RESULTS_REPO=off` turns saving off.

## How a folder is saved

`tests/ouroboros/lib/save-results.mjs <local folder> <path in the results repo>` saves one folder. It is both a command and a function:

1. It keeps a shallow, sparse clone of the results repo in `~/.cache/ob-eval-results/`. A sparse clone means the machine never downloads other runs' files.
2. It copies the folder into the clone at the given path, leaving out `repo/`, `out.tgz`, `node_modules/` and `.venv/`, and any file over 95 MB, since GitHub refuses files over 100 MB.
3. It refuses to write a path the results repo already holds, so a run never overwrites another.
4. It commits, then pushes, rebasing onto the remote once when another machine pushed first.
5. Any failure prints one line, `results not saved to GitHub: <why>`, and returns without failing the run. The local folder is never touched.

## Who calls it

- `tests/ouroboros/hosted/run.mjs` calls it right after each case's results are copied out, so a run that stops partway has still saved every case that finished. This covers hello-bench, build-bench on the hosted service, and hello-build.
- `tests/ouroboros/build-bench/run.mjs`, the local Docker mode, removes the case's `repo/` once the change is captured, unless `--keep` is given, and then saves the case.
- `tests/ouroboros/evals.sh` saves each report folder it or the engine wrote during the run.

The runners don't touch `INDEX.md` or the README notes in the results repo. People curate those.

## Testing

`tests/ouroboros/save-results.test.mjs` runs the save against a local bare repo standing in for GitHub. It checks what is left out, that nothing is overwritten, and that a failure leaves the run alone. The real runs in the completion criteria check the push to `yiouli/ob-eval-results`.
