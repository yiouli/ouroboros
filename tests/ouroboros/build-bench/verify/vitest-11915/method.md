# vitest-11915: workers that outlive a killed vitest

## How people judged the real change

The change is two PRs by one maintainer. [#11924](https://github.com/vitest-dev/vitest/pull/11924) makes a forks worker exit
when its channel to the main process closes. [#11939](https://github.com/vitest-dev/vitest/pull/11939) adds one helper process,
the watchdog, that kills workers stuck in a synchronous loop.

- **Review.** Another maintainer approved both without asking for changes; the only words are "Interesting approach, but looks
  good!" on #11939. The design was settled earlier, in the [issue's comments](https://github.com/vitest-dev/vitest/issues/11915):
  one helper for the whole run instead of a thread in each worker, a `disconnect` handler as well, a helper that survives the
  signals of Ctrl+C and a closed terminal, SIGKILL for the workers, ended workers forgotten, and only for the forks pool. The
  task text includes those comments.
- **Tests.** End-to-end tests start vitest, kill it with SIGKILL while a worker is idle (forks) or in `while (true) {}` (forks
  and vmForks), and wait for the worker to go. No test covers the signals, the forgetting of pids or the end of a normal run.
- **CI.** The [workflow](https://github.com/vitest-dev/vitest/blob/main/.github/workflows/ci.yml) runs lint with a formatting
  check, type checks, and all test suites on Linux, Windows and macOS. GitHub no longer shows the checks of these PRs.
- **Proof.** The tests, and a diagram in #11939 of a normal run and of a killed one.
- **Later fixes.** [#12039](https://github.com/vitest-dev/vitest/pull/12039): under Bun no forks worker could start, since Bun's
  channel has no `unref` ([#12037](https://github.com/vitest-dev/vitest/issues/12037)). Nothing was changed for Node as of
  2026-12-26.

## How the case is verified

`files/checks.mjs` runs the built `vitest` command as the reporter did, kills it, and reads `/proc` to see what is left.
Test files report their worker's pid through a file, so no check depends on what a change calls its helper.

- The issue's reproduction, then several stuck workers at once, then vmForks.
- For the idle worker, the check kills the helper first. Only the worker's own `disconnect` handling can then end it.
- For the signals, the test ignores the signal and loops. The whole process group gets the signal, then vitest is killed.
- For ended workers, a small preloaded library (`files/reused-pid.c`) sends any signal meant for an ended worker's pid to an
  unrelated process instead, as if the system had reused the pid. That process must survive.
- For normal runs, exit codes, processes left behind, and a program that uses the API and must end by itself.

Six deliberate faults in a working build (such as a helper that never forgets a pid, or one for each worker) each failed the
check meant for it. The project's own end-to-end tests of pools, worker exits, cancelling, worker counts and hook timeouts run
as they were at the base, all 35. Lint and type checks cover the whole repository, as in CI.

## Left out

- Bun: the issue is about Node, and the fault comes from a method Bun lacks.
- Windows and macOS: the environment is Linux.
- A finished worker that ignores SIGTERM. At the base it still ends by itself and runs its `exit` hooks. A `disconnect` listener
  that stays after teardown keeps it alive until vitest's SIGKILL, so the hooks are lost. #11924 removes the listener, but
  nobody discussed it and no test of the project covers it.
- Debugger flags and `NODE_OPTIONS` reaching the helper: the real change shields it, but nobody asked for it.
- The names `watchdog.ts` and `vitest-watchdog`, and whether the helper is stopped when the pool closes or ends with vitest.
