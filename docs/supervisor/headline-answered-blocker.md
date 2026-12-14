# A build's headline ignores whether the owner answered its blocker

## Problem

A build's headline status shows on its status card, in the work overview and in the dive header. It reads
In Progress forever when the owner answered its blocker in Slack, but the session replied, went idle and left the
blocker open. On 2026-12-14 four builds sat that way for hours. In each, the session couldn't merge the pull request
the owner said to merge, or it stopped after saying it would.

The cause is one line in `workStateOf` (`command-center/src/server/core/supervisor/Reports.ts`). It leaves out
any blocker the owner answered from what stops the build, so the build counts as waiting on its session. The nudge
rule still sees the open blocker and leaves the build alone, so nothing ever moves the headline.

## Decision

The headline follows the owner's rule from GH-38 exactly:
- A build reads In Progress while any of its sessions works.
- A build reads blocked when none works and something only the owner clears stops it. That is an open blocker in
  the work record, a prompt or question waiting on the owner, or a usage limit.

An answer the owner gave plays no part. `workStateOf` drops its `answerOf` filter and its `db` parameter. A session
that takes the answer starts working, which turns the headline to In Progress on the supervisor's next check. A
session that takes it and stops with the blocker still open reads Waiting on You. The owner then sees that the build
still waits on them, and its session's last reply in the dive says why.

## Unchanged

- An answered blocker still drops off the status message's list of what waits on the owner at once (GH-1135-D2).
  That list reads `answerOf` on its own, apart from the headline.
- The nudge rule is unchanged. A build with an open blocker gets no nudge.
- A stopped session with nothing blocking it still reads In Progress while the supervisor nudges it (GH-38-D2),
  and the supervisor's manual-dive blocker alone still reads Error.

## Verification

- A unit test in `Reports.test.ts` covers an answered, still-open blocker with no session working, and expects
  Waiting on You.
- `run-command-center`'s driver gets a new step. After the test owner picks Staging and the build's session takes it,
  the step waits for the session to go idle. Then it checks that `GET /api/overview/<project>` lists the build as
  `waiting_on_you`.
