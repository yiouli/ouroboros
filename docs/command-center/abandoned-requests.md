# A request whose hook gave up stays open

## Problem

The command center shows a session as "needs approval" while the session has an open approval request or
question in the session runner. The runner closes a request in three cases: someone answers it, the session is
stopped, or its process exits.

The plugin's hook asks the runner and then polls until someone answers. Claude Code gives up on a hook after 20
minutes. The hook then answers the tool call with "No answer: the command center could not be reached", and the
session goes on. Nothing tells the runner. The request stays open, so the status stays "needs approval" until
the process exits, which can be hours after the turn ends (`idleEndHours`). The web app's question dialog stays
open too.

The GH-1149 build's session showed this on 2026-12-14. It asked which Chrome browser to use at 20:05. The hook
gave up at 20:25, and the session recorded a blocker and went on talking with the owner. The session's status
stayed "needs approval".

## Decision

The runner closes, with no answer, a request nobody has polled for 10 seconds. A live hook always has a poll
waiting on its request: the runner answers each poll within 25 seconds, and the hook polls again at once. When
Claude Code ends the hook, the poll it had open returns, nobody polls again, and the request closes about 35
seconds after the hook ended. The runner emits `request_closed` with no answer, as it does for a stop.

ChatBridge already clears its `waiting` set on `request_closed`, and Slack's approval card already shows a closed
request as closed. The web app's copy of a request now closes on a `request_closed` with no answer too: a
permission as denied, a question with no answers. Before, it closed only on an answer.

A request whose hook still polls stays open however long it waits, mid-turn or not.

### Rejected: close a session's requests when its turn ends

A hook blocks the turn that asks, so the end of a turn looked like the moment to close. But background work, such
as a background agent, can ask while the main turn is idle. Closing at the next turn's end would cut off a hook
still waiting for the owner.

## Not changed

- Claude Code's 20-minute hook limit.
- The supervisor's headline status for a build.
- ChatBridge's `waiting` set, which holds one entry for each session. Answering one of a session's two open
  requests clears it.
