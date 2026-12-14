# How the owner's Slack replies reach a session (work record 2026-12-13-build)

The owner can answer a build in several places in Slack: an option button on a blocker, the blocker's dialog, a
typed reply in the build's thread, or a reply in the direct messages. Today these places reach the session in
different forms, and only an option click marks the blocker answered. After this change, code picks the route,
the session gets the owner's exact words, and one record of each blocker's answer state drives every place that
shows the blocker.

## The answer state

`SupervisorDb` gets one table, `blocker_answers`. Each row is one blocker the owner answered, keyed by the
build's work key and the time the blocker opened (`opened_at`, as the work record gives it). A row holds the
owner's words, its state (`sent` or `delivered`) and when that state was set.

- **open**: no row. A blocker with no row asks the owner as today.
- **sent**: written just before delivery starts.
- **delivered**: written when the runner wrote the words to the session, or queued them.
- **failed**: the row is deleted, so the blocker is open again. The thread says why, as today.
- **cleared**: the session called `work_unblock`, so the snapshot no longer lists the blocker. After each
  snapshot, `Reports` deletes the rows of blockers that are no longer open.

The table replaces the in-memory `Reports.answered` set and the `answered` dependency of `OwnerThreads`, so the
state survives a restart.

### Every place reads it

`BlockerItem` in the relay gets `answered: { words: string; delivered: boolean } | null`. `Reports.actionsOf`
fills it from the table instead of skipping the blocker. The Slack messenger draws an answered blocker with the
line `Answered: “<words>”`, followed by `waiting for the session` once delivered or `passing it on…` while sent,
and with no option buttons. The dialog of an answered blocker shows the same line and has no "Tell the session"
input and no Send button.

The headline (the overview's and the status card's state) ignores the answer: it reads In Progress once the session
works, and Waiting on You while none works and the blocker stays open (headline-answered-blocker.md).

`Reports.answerChanged(key)` redraws everything that shows the build's blockers. It edits the status card
(`refreshCards`), the open blockers reply in the build's thread (the `action` row whose cause starts
`halted:`), and the overview (`refreshOverview`). Every write to the table calls it. A dialog that is already
open isn't redrawn; one opened after the change reads the redrawn card.

## Delivery to the session

One method, `OwnerThreads.toSession(piece, input, root, blocker?)`, replaces `decision`, `passOn`, `PASSING_ON`,
`ASK_TAIL` and `decisionText`. `input` is one of an option's label, typed text, Resume or Abandon.

1. When the session has an open request that `Approvals` holds, the input goes through `Approvals.typed`, the
   path a reply under the request takes today. A question takes the words as its answer, and the delivery is
   done. A permission is denied, and the words go on to step 2.
2. Otherwise the words go to the runner with the `chat` sender, exactly as the owner gave them. `deliver.ts`
   takes the sender as an argument and keeps its fallbacks for a session that runs in a terminal (a message
   between sessions, then a take-over). On `sent` or `queued`, the delivery is recorded in the dive's
   conversation with `recordDelivery(…, "chat")`, so the dive shows the words as the owner's.
3. When the build has more than one open blocker and the input answers a known one, code puts one line first:
   `Re: your blocker "<the first line of its question, or of what it needs>":`, then a blank line, then the
   words. With one blocker open, or none, the words go alone.
4. Resume sends `RESUME_WORDS` unchanged, since they are already the owner speaking. Abandon sends
   `I abandoned this work. Stop working on it, and end your turn.`

The thread lines stay as today: "Delivered to the session working on …", the queued and failed lines, and the
received mark on the owner's message. An `owner_decision` check is still recorded with the delivered text, so
the session's reply comes back in the thread. `Checks.answerAfter` finds the reply after the user message that
equals that text, which works for plain words too.

`waitsForOwnerApproval` is removed. A session that needs approval and has no request that `Approvals` holds gets
the words as typed input, the same as the dive.

## Routing

`OwnerThreads.message` decides the route before any supervisor agent sees the message:

| Where the owner acted | Route |
| --- | --- |
| An option button on a blocker (status card, blockers reply, dialog) | the session, with that option's label |
| The dialog's "Tell the session" text | the session, with that blocker |
| A reply in a build's thread while the session has an open request | the session (step 1 above) |
| Any other reply in a build's thread | the classifier, which defaults to the session |
| A direct message at the top level, or in a thread under the morning summary, the overview or a supervisor conversation | the classifier, which defaults to the supervisor |

A thread is a build's thread when its root is a build's status message (`db.latestInThread(root).work_key` is a
work key).

### The classifier

`Ai.route(input)` makes one `claude -p` call through `aiArgs`, with the model `haiku`, a 20-second timeout, one
attempt and the JSON schema
`{ to: "session" | "supervisor", work: string | null, blocker: number | null }`. The prompt lives in
`supervisor/prompts/router.md`. It returns a label and never writes any words. Its input is:

- the place (`build_thread` or `direct_message`);
- the owner's message;
- for a build thread, the build's name and its open blockers, numbered, each with its question and options;
- for a direct message, the builds in progress with their keys and open blockers.

In a build's thread, the prompt picks `supervisor` only when the owner asks for something that needs
information from outside the session: other builds, the overall status, starting a session or setting a watch.
`blocker` names the open blocker the reply plainly answers, such as by picking one of its options. It is null
for a question, a go-ahead or an instruction that settles no blocker, even with one blocker open, and then no
blocker's answer state changes. The router's first eval found that marking a lone open blocker answered by any
thread reply marked it answered by a question about the build. In a direct message, it picks `session` only when the message names a build in progress and is
clearly an answer or instruction for it, with `work` naming that build.

When the call fails, times out, or returns a build or blocker that isn't open, the route is the place's default:
the session in a build's thread, and the supervisor in a direct message.

### Going to the supervisor

A message routed to the supervisor goes to the thread's agent as today. When it came from a build's thread, the
command center first posts, in code, `I'm answering this myself, not the build's session, because it asks about
more than that session knows.` The agent is not asked to say it: in the live run it answered with the overview
alone and skipped such an instruction.

## The supervisor agent

`send_to_session` is removed. `ask_session { work, question }` takes its place. It sends the supervisor's own
question to the session, wrapped as the supervisor's (`supervisor` sender), and records an `owner_question`
check, so the session's answer comes back in the thread for the agent to read. `supervisor.md` drops "Telling a
session something". An owner who wants to tell a session something replies in its build's thread or dives in,
and the agent says so.

## Failure

- **Classifier down**: every reply takes its place's default. A thread reply still reaches the session.
- **Delivery fails**: the answer row is deleted and every place shows the blocker open again, with its buttons.
  The thread says why.
- **Slack refuses an edit**: the failure is logged. The next snapshot's `refreshCards` tries again, since the
  card's text differs from the stored one.

## Tests

- `SupervisorDb.test.ts`: rows round-trip and survive reopening; clearing removes the rows of blockers that
  are no longer open.
- `OwnerThreads.test.ts`: each path (option, dialog text, thread reply, Resume, Abandon) sends the exact words
  with `chat`. The prefix appears only with several blockers. A failed send deletes the row. A thread reply
  under an open request goes to `Approvals.typed`. Classifier outcomes and failures route as in the table.
- `Reports.test.ts`: an answered blocker draws as answered on the card, the blockers reply and the dialog. Each
  change edits all three. `workStateOf` doesn't count an answered blocker.
- `AgentTools.test.ts`: the tool list has no `send_to_session`, and `ask_session` takes only a question.
- An eval of the router prompt on at least 12 labelled replies, run against the real model.
