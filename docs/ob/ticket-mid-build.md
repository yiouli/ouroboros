# A ticket given mid-build reaches the build's status message

## Problem

The command center names a build in Slack by its work record's ticket: the status message (the thread's
root) shows the ticket linked to its page, then the ticket's title. A build that gets its ticket after it
started never shows it. `work_start` returns the session's build in flight as it is and drops the ticket
it was given, so the record keeps no ticket and the status message keeps the session's first prompt as its
name, with no link.

## Design

- `startWork` in `packages/ob-cli/src/work.ts`: when the session already has a build in flight and the call
  gives a ticket the record doesn't hold, the record takes that ticket, gets a new `updated_at`, and is saved
  the way every other change is (`save`, which also brings the new ticket in line with the stage, blockers and
  pull requests). A call with no ticket, or the same ticket, changes nothing. The record keeps its id.
- The command center needs no change. Its snapshot reads the ticket again when the record's ticket changes
  (`Snapshot.readTicket`), and `Reports.refreshCards` edits the status message in place when the card it
  would show differs from the one posted.
- Builds learn to do it from the `work_start` tool's description and the `/ob:build` skill's `work_start`
  sentence: call it again with the ticket when the build gets one after it started.

## Not changed

- The record id, which names the ticket only when the build started with one.
