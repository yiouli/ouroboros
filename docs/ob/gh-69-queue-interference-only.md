# ob's queue keeps interfering runs apart, and hosted work stays hosted

Ticket: https://github.com/yiouli/ouroboros/issues/69. Requirements: HELLO-R50, HELLO-R51. Defaults the owner
can correct: GH-69-D2 to GH-69-D5.

## Problem

`/ob:hello` adds each unit's heavy whole-check commands to the profile's `queue.commands`. The queue hook then
makes every matching command wait its turn on the machine. That caps the machine's resource use, which ob
doesn't do (HELLO-R51). On a project whose heavy work runs in the hosted environment, it also approves local
runs that belong there. On 2026-12-13 a build ran `pnpm install` and `tests/ouroboros/evals.sh` on the owner's
machine through `ob queue run`, and helped stall it.

## Design

### Two lists in the profile, each with one meaning

- `queue.commands` keeps its name and changes its meaning: commands that would interfere with another run of
  themselves, such as one that holds a fixed port, a shared test account or one shared app. The hook makes
  each wait its turn, as today. A heavy command that interferes with nothing is never in it (HELLO-R50).
- `hosted.commands` is new: commands the project runs in its hosted environment. On this machine the queue
  hook refuses a matching command outright and names the skill to use instead (GH-69-D2). The message
  names the `check-<unit>` skill, and for a command under `tests/ouroboros/evals` the eval wrapper; the hook
  reads each unit's check and run skill names from the profile's units, so it names `check-<unit>` and
  `run-<unit>` for the unit, or both when it can't tell which.

The refusal comes before the queue check, and it doesn't need a command center: it holds on every machine
with ob loaded.

### Inside the environment, nothing is refused

The hook runs in a container when an agent works inside the hosted environment, such as an eval's sessions
in the `ob` service. There the same commands are the point. The hook skips the hosted refusal when it runs in
a container, which it tells by `/.dockerenv` or `/run/.containerenv` existing. A developer who runs Claude
Code in a dev container on their own machine gets no refusal; that fails open, which is the safe side.

### /ob:hello

A lane still reports its heavy whole-check commands as `heavy`. On each lane's return:

- with Pixie picked for heavy work, /ob:hello adds each `heavy` pattern to `hosted.commands`;
- with this machine picked, it adds them nowhere, since ob caps no use (HELLO-R51);
- a lane reports a command that would interfere with another run of itself, such as a driver that holds one
  shared test app, as `shared`, and /ob:hello adds those to `queue.commands`.

The lanes stop wrapping whole checks on this machine in `ob queue run` unless the check is in `shared`.
A review of an earlier setup rewrites both lists from what its lanes report, so stale patterns go
(GH-69-D4).

### ob access

The build and environment proofs stop waiting for the queue because they are heavy. A credential check that
starts a real Claude Code session still waits its turn (GH-69-D5).

### This repo's profile

`queue.commands` becomes empty. `hosted.commands` takes the heavy patterns it held: pnpm install, build and
test; `tests/ouroboros/run-all.sh` and `evals.sh`; `claude plugin eval`; docker builds; local-compose ups.

## What doesn't change

`ob queue run`, the command center's queue and its long poll stay as they are. Commands run through
`pixie-env` match neither list, since every pattern is anchored at the command's start.
