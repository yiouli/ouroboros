# A waiting build is seen as waiting, and its blocker is told once (GH-98)

## Problem

A session's status counts it as working while any background command it started is open. On 22 December a
command that could never end hid that the GH-97 build was waiting for the owner. The blocker message is
sent only when a build stops, so it was never sent. The movement check waits two hours.

## One message per blocker

The reports send each open blocker of a build in progress as its own reply under the build's status message, the
first time a snapshot holds it, whether or not the build's sessions work. The `sent` table keeps the reply as a
`blocker` row whose cause is the blocker's `opened_at`. While that row is open the blocker is not sent again, so stops
and restarts add nothing. When the chat refuses the message no row is written, and the next snapshot tries again.

### One status for a blocker (GH-109)

The reply has no status of its own. It shows the blocker's, read from the build's record and the owner's stored answer,
as the status message, the dashboard and the blocker's dialog do:

| Status | When | What the reply shows |
| --- | --- | --- |
| open | the record holds it uncleared, with no answer | the ask and its buttons |
| resolving | the owner answered, and the record still holds it uncleared | "Resolving: you answered “…”", no buttons |
| resolved | the record cleared it, or the build was delivered or abandoned | "Resolved: this no longer waits on you." |

A build missing from a snapshot says nothing about its blockers, so its replies and stored answers stay as they are.

An open blocker with no open reply gets a new one. This covers a build that ended and then went on, and a blocker
an earlier release listed in a stop's reply, which it closed when the build worked again. Such a reply counts as told
only until it closes. The new reply notifies the owner, which editing the old one would not.

A build that stops still raises `halted`, which watches and the status message use. Its reply now lists only what is
no recorded blocker: a permission prompt, a question or a usage limit. With none of those, nothing is posted.

The reply says the build "needs you" rather than "stopped and needs you", since the build may carry on.

## Waiting when it waits

`sessionStatus` counts background work only while the turn has ended and `waits(sessionId)` is false. The supervisor
answers `waits` from its last snapshot: the session's build has an open blocker, or every background command
it lists is gone or waits on itself. Dive in, the status message and the supervisor's list share the rule. An open
dive's status line is redrawn when the answer changes.

## Reading the background commands

For each session whose turn has ended, the snapshot reads the tasks its transcript holds open and matches them to
the processes under the session's process: Claude Code sends a background shell's output to `tasks/<id>.output`.

| State | How it is known |
| --- | --- |
| running | a process other than `sleep` used processor time or moved data since the last snapshot |
| timed | only `sleep` is left, and the command has no loop |
| stuck | a loop that waits until `pgrep -f` finds nothing, while the only matches are such loops, its own included |
| quiet | anything else |
| gone | its process was seen before and no longer exists |
| unknown | no process was ever seen: a sub-agent, or a machine without `/proc` |

`pgrep` itself is run with the command's own pattern, so its answer is the one the loop gets.

A stuck command is raised at once, a quiet one after 15 minutes, a running one 2 hours after it started. Each is
raised once per command: the check's text names the task's id, as a stale record's check names its finding. These checks
don't count toward the two nudges after which the owner is told, since a command may rightly run long. An
unanswered one does lead to that after `answer_minutes`.

The 2-hour check on a quiet work record stays for a session in the middle of a turn, and for one with an unknown task,
which covers macOS.

## Checks that don't go quiet

A session that can't be got going is reported by the blocker the supervisor records, which is now sent like any other
blocker, whatever the session's status. That blocker is withdrawn only when a working session has written
something since it was recorded.

## Set aside

- **Checking every 15 minutes (pull request #34).** It interrupts sessions whose jobs are running.
- **Stopping a stuck command for the session.** The session knows what it was waiting for.
