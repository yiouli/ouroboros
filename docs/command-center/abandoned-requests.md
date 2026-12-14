# A request outlives the turn that asked it

## Problem

The command center shows a session as "needs approval" while the session has an open approval request or
question in the session runner. The runner closes a request in three cases: someone answers it, the session is
stopped, or its process exits.

The plugin's hook asks the runner and then polls until someone answers. Claude Code gives up on a hook after 20
minutes. The hook then answers the tool call with "No answer: the command center could not be reached", and the
session goes on. Nothing tells the runner. The request stays open, so the status stays "needs approval" until
the process exits, which can be hours after the turn ends (`idleEndHours`).

The GH-1149 build's session showed this on 2026-12-14. It asked which Chrome browser to use at 20:05. The hook
gave up at 20:25, and the session recorded a blocker and went on talking with the owner. The session's status
stayed "needs approval".

## Decision

When a turn ends, the session runner closes every request of that session that is still open, the same way a
stop does: each emits `request_closed` with no answer. A hook blocks the turn it runs in, so no request can still
be asked once its turn has ended. ChatBridge already clears its `waiting` set on `request_closed`, and Slack's
approval card already shows a closed request as closed. Both follow without other changes.

A request still asked mid-turn is untouched. The status stays "needs approval" until the request is answered or
the turn ends.

## Not changed

- Claude Code's 20-minute hook limit.
- The supervisor's headline status for a build.
- ChatBridge's `waiting` set, which holds one entry for each session. Answering one of a session's two open
  requests clears it.
