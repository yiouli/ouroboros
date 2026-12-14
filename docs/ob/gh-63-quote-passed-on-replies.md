# Quoting the owner's Slack replies passed into another session (GH-63)

## What changes

`ob context record` accepts a `said` quote when it is the owner's words in a Slack reply the command
center passed into any session of the project, not only the session running the command. The test for
the command center's old relay sessions goes, with the record fields that only it read.

## How a Slack reply reaches a session today

The command center writes the owner's exact words into the build's session as a program prompt
(`turnOrigin: "sdk"`), through `SessionRunner.send` with the `chat` origin. Nothing in the transcript
tells that prompt apart from any other program's prompt, such as a headless run's brief or the
requirements judge's prompt, which copy other text.

The command center records each delivery in its own database, `chat.db` in its state folder
(`PIXIE_RELAY_STATE_DIR`, or `~/.pixie-relay`). Table `deliveries` holds the session id, the SHA-256 of
the trimmed text it sent, the time and the origin: `chat` or `owner` for the owner's words,
`supervisor` for the supervisor's own (`command-center/src/server/core/chat/ChatDb.ts`). On this machine
on 2026-12-14, 14 of its 15 latest `chat` rows matched a program prompt of that session word for word.

When the owner answers one of several open blockers, the command center opens the words with
`Re: your blocker "<the question's first line>":` and a blank line (`ownerText` in `OwnerThreads.ts`).
The question is an agent's text, not the owner's.

## The check

In `readEntry()` of `packages/ouroboros-engine/src/graph/quotes.ts`, a program's prompt of another
session counts as the owner's words only when the command center's `deliveries` table holds a row for
that session, with the hash of the prompt's text and the origin `chat` or `owner`. The words are the
prompt's text, after the `Re: your blocker` line when it opens with one. Every other program prompt of
another session is still refused.

The engine reads `chat.db` read-only with Node's built-in SQLite (`process.getBuiltinModule`, so the
module loads only when a check needs it). It reads the table once per check, only when a program prompt
of another session holds the quote. A missing or unreadable `chat.db` means no prompt of another
session counts, as today.

The engine keeps its own copy of the table's name and columns, the hash rule, the origins and the
blocker line, since it can't import the command center. A comment names `ChatDb.ts` and
`OwnerThreads.ts` as where they come from.

## What goes

- `relayedWords()`, `relayFolder()` and `OWNER_MESSAGE`: the relay sessions they read stopped on
  23 November, so they never match.
- The node field `relayed` and the document field `session` of `ob context record`: only
  `relayedWords()` read them. A document that still has them is refused as having a field record
  doesn't know, so a stale caller learns of it instead of recording an unchecked quote.
- The z-project-manager skill gives every message of the owner as `said`. Nodes already in the graph
  with a `relayed` attribute stay as they are.

## Options set aside

- Recognizing the supervisor's old opening line, "From the command center's supervisor, passing on the
  owner's words": the command center no longer sends it, so only old transcripts hold it.
- Marking the owner's words in the prompt itself: the session would no longer get the owner's exact
  words, which the owner asked for when replies moved to typed input.
- Having the command center name the build's sessions to the project manager's run: every program
  prompt of those sessions would count, the supervisor's own messages among them.
- Keeping `relayed` as a second name for `said`: two names for one check, for no caller that needs it.
