# A build's headline follows its session and its blockers (GH-38)

A build's headline status, which the status card, the Slack overview, the web app's overview and the card the dive
shows all display, comes from one rule over the build's live sessions and its blockers. When the supervisor's
nudges fail, it records a "manual dive in needed" blocker in the build's work record, so the card and the record
agree. Requirements: SV-R74, SV-R75, SV-R76, SV-R77 and SV-R40 as changed. Defaults the owner may still correct:
GH-38-D2 to GH-38-D8.

## What was wrong

- `workStateOf` (`Reports.ts`) said In Progress for any build not delivered, abandoned or halted, so an idle
  session with no blocker showed In Progress.
- The card reads the newest work record of its ticket (`cardKey`), but `isHalted` looks only at the sessions that
  record lists. On GH-1124 the ticket had two records, each listing one session. The newer record held a blocker
  ("let the other session finish") while the other record's session worked, so the card said Waiting on You during
  work.
- The failed-nudge state was a flag in the supervisor's database (`blocker:cannot_resume`). It closed whenever the
  record, ticket or a pull request changed (`resumed`), and the next check raised it again. On GH-1124, GH-2 and
  GH-794 it opened and closed about every 2 minutes for 2 hours, and for GH-794 each opening reached Slack.

## The rule

`workStateOf(key, all)` in `Reports.ts` computes the headline from `isHalted(key, all)` and `stopsOf(piece)` in
`events.ts`, and every place uses them: the card, both overviews, the dive's card and the `halts` rule that posts a
stopped build's message. Neither reads the supervisor's database any more.

1. Delivered and abandoned are the record's stage, as today.
2. The build's sessions are those of every in-progress work record with the same ticket and project, the card's own
   record included. A build without a ticket has only its own record's sessions.
3. **In Progress** when any of those sessions is working.
4. Otherwise, the build is stopped on the owner when any of these holds:
   - its record holds an open blocker;
   - a session waits on a permission prompt or a question (`needs_approval`, or `waiting_for_input` with
     `waitingOn`);
   - a session is at its usage limit.
5. **Error** when the only one of those is the supervisor's manual-dive blocker; **Waiting on You** otherwise.
6. **In Progress** when none holds: a stopped session with nothing blocking it, which the supervisor is still
   nudging (GH-38-D2).

The display keeps its five states and their marks.

## The supervisor's blocker

- ob gets two commands, `ob work block <id>` and `ob work unblock <id>`, beside `ob work abandon`. `block` opens
  one blocker marked `by: "supervisor"`, whose actions are today's "Session can't be got going" text: press
  Resume, or Dive in and send "continue"; Abandon drops the build. It returns the open one when there is one
  already. `unblock` clears only that blocker. Neither touches any other blocker, so the build's agent still owns
  the rest of its record (SV-R40).
- The `Blocker` type in ob and the snapshot's `blockerSchema` carry the optional `by` field.
- The rules still raise Session can't be got going where they did (`stopped`, `turnEnded`, `noMovement`,
  `noAnswer`), and the owner still gets that one message. On that event `Reports` runs `ob work block <id>` in the
  record's project, the way `ob work abandon` already runs from `ChatBridge`.
- `Reports` keeps each such build until a snapshot shows the blocker in its record, and runs `ob work block` again
  at each snapshot until then, so a failed write is retried.
- The message's row in the supervisor's database still keeps the rules from raising it twice. While the blocker is
  open, `nothingBlocks` is false, so no nudge goes out.
- The blocker and the message end only when a session of the build works with a process running it: the `resumed`
  rule closes the message and `Reports` runs `ob work unblock <id>`. A change to the record, ticket or pull
  requests no longer ends it, since writing the blocker itself changes the record. This ends the flapping.
- Resume from the owner's thread sends "continue" as before; the blocker clears once the session works.

## Upgrade

At its first snapshot, the new supervisor writes the manual-dive blocker into the record of each build whose
Session can't be got going message is still open. A build that has since ended gets none.

## Timing

The headline is computed at each snapshot, once a minute, as today (GH-38-D8). A blocker the supervisor writes
shows on the card at the next snapshot.

## Failure

When `ob work block` or `unblock` fails, the supervisor logs it and tries again at the next snapshot; the card
follows the record, so it shows the state the record really holds. The command center needs an ob with these
commands, so ob's pull request merges and ships first.

## Pull requests

1. ob: `ob work block` and `ob work unblock`, and the `by` field.
2. Command center: `headlineOf`, sessions gathered across a ticket's records, the blocker written and cleared
   through ob, the upgrade, and tests for the GH-1124 shape, the idle window and the flapping.
