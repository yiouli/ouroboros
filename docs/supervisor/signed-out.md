# Telling the owner when Claude Code is signed out (issue 50)

Requirements SV-R78 to SV-R80, with the defaults the confirmation on issue 50 stated.

## Problem

When Claude Code's sign-in on a machine expires, every Claude call the command center starts there fails. The owner
found out only from a missing morning summary and a session's reply that read "Failed to authenticate: OAuth session
expired and could not be refreshed". The command center already words this failure well in one place, a session's
mirrored reply in its channel, which tells the owner to run `claude auth login`. The supervisor's thread replies and
the web app still show Claude Code's raw words, and no message reaches the owner unless they write first.

## What the owner sees

**Signed-out message.** On the first call that fails for this reason, the bot posts one direct message:

> :warning: **Claude Code is signed out on alienware**, so the command center can't run Claude there.
> Run `claude auth login` on alienware to sign it in again.
> Until then sessions can't answer and the morning summary waits. Once it works again, what waited goes out and the
> sessions get the messages they missed.

Later failures while it stays signed out post nothing new.

**The same words wherever the failure shows.** A session's reply in its channel, the supervisor's reply in a direct
message thread, and the web app's view of the failed turn all open with the same two sentences, the headline and the
action, and end with the sentence saying what happens once it works again. Claude Code's own words stay quoted under
them, never shown alone.

**Works-again message.** Once a call succeeds again, the bot posts one direct message:

> :white_check_mark: **Claude Code works again on alienware.** The morning summary that waited goes out now, and
> 2 sessions got the messages they missed.

It names only what applies: the summary when one was waiting, and the sessions when any missed a message.

The machine's name is `os.hostname()`, the name the owner sees in the bot's name for that machine.

## Design

### One set of words

`src/lib/signed-out/signedOut.ts` holds the words: the headline and action for a machine name, the sentence about
what happens next, and the works-again message. The server and the web app both import it, so the wording lives in
one place.

### Telling a signed-out failure apart

Two kinds of call fail this way, and each says so in its own output:

- **A session's turn** (the runner's `claude -p --output-format stream-json` processes, which run build sessions and
  supervisor agents): the assistant message carries `error: "authentication_failed"`. Claude Code 2.1 prints this
  for a refused token as well as for an expired sign-in that couldn't be refreshed.
- **A one-shot writer call** (`Ai`, the morning summary and the supervisor's other written messages): the call
  exits 1 with nothing on stderr and prints JSON whose `is_error` is true and whose `api_error_status` is 401.

Each is matched by its field, never by the error's wording. A usage limit (`error: "rate_limit"`) and every other
failure are left as they are.

### SignIn: the supervisor's one keeper of the state

A new class, `supervisor/SignIn.ts`, keeps whether Claude Code is signed out on this machine. Two calls feed it:

- `failed(sessionId?)`: a call failed because of the sign-in. The first one while signed in posts the signed-out
  message and records it as an open `sent` row of a new kind, `signin`. A session's failure adds the session to the
  sessions that missed a message, kept as `signin_session` outbox rows so a restart keeps them.
- `worked()`: a call succeeded. While a `signin` row is open, it closes the row, sends each session that missed a
  message the supervisor message below, then posts the works-again message.

The open `signin` row is the state, so a restart of the command center while signed out sends no second message.

**Finding out it works again.** Any successful call reports `worked()`: a session's assistant message without an
error, or a writer call that printed a reply. The morning summary already retries every 10 minutes, but nothing else
runs on its own. So while signed out, SignIn also makes a probe call every 10 minutes: the cheapest model, no tools,
no settings, a one-word prompt. A failed probe costs no tokens, since the API refuses it before any model runs.

**The messages a session missed.** A failed turn leaves the owner's message in the session's transcript, followed by
the error. Once it works again, SignIn sends each such session, through the runner and resuming it when no process
runs, one supervisor message: "Claude Code was signed out on this machine, so your last turn failed before you could
answer. It works again now: answer the owner's latest messages above." Resending the owner's text would put it in
the transcript twice, while this message points the session at what it already holds.

### Where each piece plugs in

- `chat/ChatBridge.ts`, in the runner subscription it already has: an assistant message with
  `error === "authentication_failed"` calls `signIn.failed(sessionId)`, and any other assistant message calls
  `signIn.worked()`. The supervisor agent's last text for that turn becomes the shared reply, so
  `OwnerThreads.agentTurnEnded` posts the shared words.
- `supervisor/ai.ts`: `Ai` takes an optional `signIn` and reports each attempt: `failed()` for a 401, `worked()`
  for a parsed reply.
- `chat/threads/transcriptEntries.ts`: the existing `authentication_failed` headline is replaced with the shared
  words.
- Web app, `conversationList/ConversationItem.tsx`: an assistant entry whose `error` is `authentication_failed`
  shows the shared words above Claude Code's own.

## Tests

- Unit: `SignIn` posts one signed-out message for repeated failures, none after a restart while the row is open,
  and on `worked()` sends each missed session the supervisor message once and posts one works-again message that
  names the summary and the sessions. The probe runs only while signed out.
- Unit: the detectors match `authentication_failed` and a 401 and nothing else (a `rate_limit` error, a plain
  `is_error`).
- Unit: `transcriptEntries`' reply and the supervisor agent's thread reply carry the shared words.
- End to end, in the test copy on Pixie: the driver points the copy's `sessions.claude_path` at a wrapper that runs
  Claude Code with a refused token while a flag file exists. It removes the flag to sign back in, which checks every
  criterion in real Slack.

## Not in this change

Warning before the sign-in expires, renewing it automatically, and failures with other causes, such as usage limits.
