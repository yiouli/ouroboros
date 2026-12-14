# Quoting the owner's Slack replies passed into another session (GH-63)

## What changes

`ob context record` accepts a `said` quote when it is the owner's words in a Slack reply the command
center passed into a build's session, when the command center names that session. The command center
names the build's sessions when it runs the project manager. The test for the command center's old
relay sessions goes, with the record fields that only it read.

## How a Slack reply reaches a session today

The command center writes the owner's exact words into the build's session as a program prompt
(`turnOrigin: "sdk"`), through `SessionRunner.send` with the `chat` origin. Nothing in the transcript
tells that prompt apart from any other program's prompt, such as a headless run's brief or the
requirements judge's prompt, which copy other text.

The supervisor's own messages to a session start with "From the command center's supervisor"
(`ProjectManager.ts`). When the owner answers one of several open blockers, the command center opens
the words with `Re: your blocker "<the question's first line>":` and a blank line (`ownerText` in
`OwnerThreads.ts`). The question is an agent's text, not the owner's.

## The command center names the sessions

When the project manager runs the z-project-manager skill, the command center adds
`OB_OWNER_SESSIONS` to the run's environment: the ids of the sessions the conversation's owner
messages came from, separated by commas (`ownerSessions()` in `ProjectManager.ts`, used by the
spawn in `ChatBridge.ts`). The command center already knows these sessions: they are the build's
sessions it read the conversation from.

The owner decided on 2026-12-14 that the command center tells ob which sessions hold their Slack
replies, instead of ob reading the command center's own database (`chat.db`).

## The check

In `readEntry()` of `packages/ouroboros-engine/src/graph/quotes.ts`, a program's prompt counts as the
owner's words in two cases:

- it is in the session the command runs in, as today;
- it is in a session `OB_OWNER_SESSIONS` names, and it does not start with "From the command center's
  supervisor". The words are the prompt's text after the `Re: your blocker` line when it opens with one.

Every other program prompt is still refused. Without `OB_OWNER_SESSIONS`, the check is what it was.

## What goes

- `relayedWords()`, `relayFolder()` and `OWNER_MESSAGE`: the relay sessions they read stopped on
  23 November, so they never match.
- The node field `relayed` and the document field `session` of `ob context record`: only
  `relayedWords()` read them. A document that still has them is refused as having a field record
  doesn't know, so a stale caller learns of it instead of recording an unchecked quote.
- The z-project-manager skill gives every message of the owner as `said`. Nodes already in the graph
  with a `relayed` attribute stay as they are.

## Limits

- Any program prompt in a named session counts, apart from the supervisor's own messages. A prompt
  some other program wrote into a build's session would count too. Today only the command center
  writes program prompts into a build's session.
- Only the project manager's run gets `OB_OWNER_SESSIONS`. A build quoting a reply in its own session
  needs nothing new, since the session the command runs in already counts.

## Options set aside

- Reading the command center's delivery log, `chat.db`: it ties ob to the command center's private
  schema and state folder, and the owner chose the command center naming the sessions instead.
- Recognizing the supervisor's old opening line, "From the command center's supervisor, passing on the
  owner's words": the command center no longer sends it, so only old transcripts hold it.
- Marking the owner's words in the prompt itself: the session would no longer get the owner's exact
  words, which the owner asked for when replies moved to typed input.
- Keeping `relayed` as a second name for `said`: two names for one check, for no caller that needs it.
