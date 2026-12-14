# Quoting the owner's Slack replies passed into another session (GH-63)

## What changes

`ob context record` accepts a `said` quote when it is the owner's words in a Slack reply the command
center's supervisor passed into any session of the project, not only the session running the command.
The test for the command center's old relay sessions goes, with the record fields that only it read.

## How a passed-on reply looks

The supervisor sends the reply as a program prompt (`turnOrigin: "sdk"`) whose text is
`From the command center's supervisor, passing on the owner's words:\n\n<words>`
(`decisionText` in `command-center/src/server/core/supervisor/OwnerThreads.ts`). For a question it adds
`\n\nAnswer in one short paragraph, which the supervisor passes back to the owner. Then carry on.`
Real transcripts on this machine hold exactly that shape.

## The check

In `readEntry()` of `packages/ouroboros-engine/src/graph/quotes.ts`, a program's prompt of another
session counts as the owner's words only when its text opens with the supervisor's line. The words are
the text after the first blank line, with the question tail taken off when it ends the text. The opening
line and the tail are never the owner's words. Any other program prompt of another session is still
refused, as before, because ob's own headless runs submit prompts that copy other text.

The engine keeps its own copy of the opening line and the tail, since it can't import the command
center. A comment names `OwnerThreads.ts` as where they come from.

Anyone who can submit a prompt to a session of the project could write that opening line. That was
already true of the session running the command, and the check is about where the words came from, not
an access control, so this is accepted.

## What goes

- `relayedWords()`, `relayFolder()` and `OWNER_MESSAGE`: the relay sessions they read stopped on
  23 November, so they never match.
- The node field `relayed` and the document field `session` of `ob context record`: only
  `relayedWords()` read them. A document that still has them is refused as having a field record
  doesn't know, so a stale caller learns of it instead of recording an unchecked quote.
- The z-project-manager skill gives a passed-on reply's words as `said`, like any other words of the
  owner. Nodes already in the graph with a `relayed` attribute stay as they are.

## Options set aside

- Keeping `relayed` as a second name for `said`: two names for one check, for no caller that needs it.
- Matching the opening line anywhere in a prompt: a prompt that copies a passed-on reply, such as the
  requirements judge's prompt, would then count.
