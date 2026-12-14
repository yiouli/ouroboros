# GH-59: take over an idle session another process runs, and say why a message waits

Requirements: CC-30, CC-39, CC-40, CC-41, SV-R66. Decisions: GH-59-D5 (the owner's), GH-59-D6
(an assumption the owner hasn't reviewed), GH-59-D7 (SV-R66 covers only the supervisor's own messages; it
replaces GH-59-D4).

## The shared take-over step (GH-59-D5)

`SessionRunner.takeOverIdle(sessionId)` is the one step both kinds of delivery call:

- It lists `claude agents --json` for a process other than the runner's own that runs the session.
- None: it answers `"free"`.
- One that is idle (an interactive entry whose `status` is `idle`, a background one whose `state` is `done`): it
  stops it with the existing `takeOver` (SIGTERM, then SIGKILL after 10 s, or `claude stop` for a background
  session) and answers `"taken_over"`. A failed stop throws `takeover_failed`, as today.
- One that is mid-turn: it stops nothing and answers `{ mid_turn: HeldElsewhere }`. The caller decides: the owner's
  channel message asks the take-over question, a supervisor message goes between sessions.

`HeldElsewhere` is unchanged: the step lists again itself, right before it stops anything, so a terminal that
started a turn meanwhile is never cut off.

## The owner's channel messages (DeliveryRouter)

Unchanged first step: `runner.send(sessionId, text, "chat")`, which writes typed input to the runner's process or
resumes the session. When it answers `held_elsewhere`:

1. The status line says the command center is taking the session over.
2. `takeOverIdle`. On `"free"` or `"taken_over"` the message goes through `send` again, as typed input. On a
   failed stop the message is marked undelivered with the take-over's reason, as after a confirmed take-over today.
3. On `mid_turn` the message is held and the existing Stop it and send / Cancel question is posted, with the
   status line saying the message waits on that question (CC-30).

A message between Claude Code sessions is never used here (CC-41).

## The owner's replies in a build's thread (OwnerThreads)

Pull request #45 made these the owner's own words, typed into the session with the `chat` origin, and sent them
through the supervisor's `deliver()`. That path fell back to a message between sessions for a session another
process runs. The owner said a message the owner writes never goes between sessions (GH-59-S3), so these move to
their own code in `OwnerThreads`: `runner.send` typed, then `takeOverIdle` on `held_elsewhere` and `send` again.
Mid-turn elsewhere, the thread says the session is mid-turn there and the router posts the same Stop it and send /
Cancel question in the thread (`DeliveryRouter.askTakeOver`). Its answer comes back to `OwnerThreads.takeOverAnswered`:
after Stop it and send the words go as typed input; after Cancel, or a failed stop, the thread says they didn't go.
SV-R66 covers only the supervisor's own messages (GH-59-D7), so these follow CC-41 and CC-30 like a dive's message.

## Supervisor messages (deliver.ts)

`deliver(deps, sessionId, text, resume)` now always ends in a message between sessions (SV-R66):

1. `takeOverIdle`. `mid_turn`: send between sessions at once, without asking or stopping it (GH-59-D6). A failed
   stop answers `held_elsewhere` with the reason.
2. The runner runs the session (`runner.state` is not null): send between sessions.
3. Nothing runs it: unless the session was just taken over or `resume` is set, answer `not_running`, as the
   movement checks expect today. Otherwise `runner.resumeIdle(sessionId)` starts `claude --resume` with no message,
   then the message goes between sessions. At the `max_running` cap the resume waits for a free place, `deliver`
   answers `queued`, and the message is sent once the process starts.

A message between sessions needs the session's live name from `~/.claude/sessions/<pid>.json`. A headless
`claude -p --input-format stream-json --resume <id>` writes that file, with a name, within seconds of starting and
before any input, and a message between sessions to it starts a turn there (tried on this machine with Claude Code
2.1.346). `sendToPeer` waits up to 30 s for the name to show, for the resume just started.

`resumeIdle` spawns the process and marks it idle, with the usual idle timer. The runner already notices a turn the
process starts on its own (its `init` and `assistant` messages), so the turn the message starts shows as working
in Slack and the web app.

The dive no longer shows a supervisor message as the supervisor's typed words, since it is no longer typed: the
mirror skips messages between sessions, as it does today for a session a terminal runs.

## Why a message waits (CC-40)

The relay's status line gets one status per reason instead of one `queued`:

| Status | Shown when | Text |
| --- | --- | --- |
| `queued` | the runner's `waiting` list holds it: every place under `max_running` is mid-turn | :clock3: Queued: every session slot is busy |
| `restarting` | the process closes at its turn's end for a new model or effort level | :clock3: Waiting: the session restarts with its new settings when this turn ends |
| `renaming` | a rename runs in the process | :clock3: Waiting: the session is being renamed |
| `taking_over` | the take-over step is stopping the other process | :clock3: Taking the session over from the other process that runs it |
| `awaiting_takeover` | the message waits on the take-over question | :clock3: Waiting for your answer: the session is mid-turn in another process |

`SessionRunner.waitsFor(sessionId)` says which of the first three a `queued` answer from `send` means, checked in
the same order `send` checks them. The supervisor's thread line for a queued owner reply uses the same reason.
