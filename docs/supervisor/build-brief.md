# The supervisor's build brief

The supervisor starts a build with a brief written from the whole Slack thread, not with the owner's last
message. When the thread doesn't say what a short reply means, it asks the owner and starts nothing.

## Why

The owner reported builds that started with a fragment: "ouroboros" (the answer to "which project?"), or
the owner's four answers without the four questions they answered. The supervisor's instructions caused it:
"call `start_session` with the owner's task in their own words, nothing added", and `start_session`'s
`task` argument says "the owner's task, in their words".

## Before and after

| | Before | After |
| --- | --- | --- |
| Owner's last message | "yes, go with option 2" | same |
| Session's first message | `yes, go with option 2` | the goal; the owner's request in their words; what the supervisor found or proposed; each question with the owner's answer beside it; what was decided; every ticket, name, file and link from the thread |
| Short reply, nothing in the thread it refers to | a build starts with the fragment | the supervisor asks what it refers to; no build starts |

## What the supervisor can see

```
Slack thread                                  supervisor's agent session
──────────────────────────────────────────    ──────────────────────────
owner: message                         ──────▶ "The owner wrote: …"
supervisor: reply / ask / start        ◀────── its own tool calls
command center: "The session working on        (never handed to it)
  GH-717 answered: …"
command center: owner's reply answered a        (never handed to it)
  build's open question
```

Posts the command center makes in the thread by itself never reach the agent, so a brief written from its
memory can miss a build's answer. A new tool, `read_thread`, returns every post in the thread, the root first,
each marked owner or supervisor, with its text, as Slack holds it.

## Changes

- `command-center/plugin/agents/supervisor.md`, "Starting a build": read the thread with `read_thread`, then
  write the brief as above. A short reply whose meaning the thread doesn't settle gets a question, and nothing
  starts.
- `start_session`'s `task` argument: "a self-contained brief built from the whole thread", the same list.
- `read_thread` (`AgentTools.ts`), through `OwnerThreads.thread(root)`.
- `Messenger.replies` (relay) adds each message's `text`. Nothing in the command center calls it today, so
  only the Slack messenger and the test fake change.

## Left as is

The supervisor still never passes the owner's words to a running build (`ask_session` carries only its own
questions). The second example thread hit that rule too; changing it is separate work.
