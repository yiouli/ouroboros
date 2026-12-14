# ob's queue keeps interfering runs apart, and nothing else

Ticket: https://github.com/yiouli/ouroboros/issues/69. Requirements: HELLO-R50 to HELLO-R52. Defaults the owner
can correct: GH-69-D3 to GH-69-D5.

## Problem

`/ob:hello` adds each unit's heavy whole-check commands to the profile's `queue.commands`. The queue hook then
makes every matching command wait its turn on the machine. That caps the machine's resource use, which ob
doesn't do (HELLO-R51). On a project whose heavy work runs in the hosted environment, it also approves local
runs that belong there. On 2026-12-13 a build ran `pnpm install` and `tests/ouroboros/evals.sh` on the owner's
machine through `ob queue run`, and helped stall it.

## Design

### The queue list holds only commands that interfere

`queue.commands` keeps its name and changes its meaning: commands that would interfere with another run of
themselves, such as one that holds a fixed port, a shared test account or one shared app. The hook makes
each wait its turn, as today, and its message and the setting's description say so. A heavy command that
interferes with nothing is never in it (HELLO-R50). Where a heavy command runs is the user's choice, and ob
refuses none for running on this machine (HELLO-R52), so the hook gains no new refusal.

### /ob:hello

A lane stops reporting its heavy whole-check commands for the queue, and stops wrapping whole checks in
`ob queue run`. It reports as `shared` only a command that would interfere with another run of itself, such
as a driver that holds one shared test app, and /ob:hello adds those to `queue.commands`. A review of an
earlier setup rewrites the list from what its lanes report, so stale heavy patterns go (GH-69-D4).

### ob access

The build and environment proofs stop waiting for the queue because they are heavy. A credential check that
starts a real Claude Code session still waits its turn (GH-69-D5).

### This repo's profile

`queue.commands` becomes empty: none of its patterns interferes with another run.

## What doesn't change

`ob queue run`, the command center's queue and its long poll stay as they are. 