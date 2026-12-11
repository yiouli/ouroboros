---
name: z-communication-confirm-request
description: Step of /ob:build, and of any session whose owner states or corrects requirements. Says back only the requirements a message moved, as what must be true, and records them in the context graph.
user-invocable: false
profile-reads:
  - project.repo
  - source_control.trunk
---

# Confirm the requirements

This step runs whenever the owner tells you what to build: `/ob:build` runs it for every request,
right after it finds the ticket, and any session runs it on a message the owner typed that states, corrects
or clarifies what the product or solution must do, such as when a line starting "Requirements:"
says so. The owner reads one short reply and checks, in under a minute, that you heard them right,
and corrects the few places where you guessed. Run `ob profile context
z-communication-confirm-request` first: it names the repository and the trunk.

The owner reads this message in chat, so it must appear as your own reply text, word for word: a
command, a file or a ticket comment that holds it never shows in chat.

The owner is consulted here, not asked to approve, unless the project's profile makes the
understanding theirs to approve (see Record the owner's task). Send the reply, record it, and
carry straight on with the options it states. Never ask through `AskUserQuestion`, and never wait
for an answer but that approval. A subagent never runs this step for its brief.

## 1. Find the area and its rows

The requirements belong to the area of the code or design they are about: a folder under the docs
folder that holds its design. Find it with `ob context context "<what the message is about>"`,
which names the design parts it matches as `<area> design / <part>`, or as the area whose work
folder holds the build's ticket. Read every requirement the area holds with
`ob context export --area <area>`. An area whose export lists none has none yet. A feature that
touches no area gets a new one, named from the request in a few lowercase words joined by dashes,
which the design step keeps as its topic. Outside a build, with no area at all, say the
confirmation back and record nothing.

Read the request or the message, its ticket and anything it links, and enough of the code to know
what exists. Work with no ticket gets one now, created in the project's ticket system as its `tickets` skill says, so
that sending the message later is two steps with nothing between them.

**A new request goes from here straight to §4, the gap walk.** Sections 2 and 3 are for a later
message, and for writing the rows you record in §7.

## 2. Work out what moved

Compare what the owner said with the stored rows, one row at a time, and sort each requirement:

| What you found | It is |
| --- | --- |
| The owner states something no row says | **Added**: a new row |
| The owner rewords, narrows, widens or corrects what a row says | **Changed**: the row, with a new statement |
| The owner says a row is not a requirement, or no longer wanted | **Dropped** |
| The owner says a row is right, or doesn't touch it | **Unchanged**: left out of the message |

The owner's numbering in a message is the numbering of the list it answers, often your own earlier
reply: "#2" is the second item there, not a row id. A first request, or an area with no rows, is all
additions. Keep stored ids; an added row takes the next free number after the area's ids, in their
form (`R8` after `R7`, `SDS-R9` after `SDS-R8`), or `<AREA>-R1` onward for an area's first rows,
`<AREA>` being the area's initials in capitals. The graph holds one project, so check that
`ob context get <id>` finds nothing with a new id before you take it.

For each changed or dropped row, run `ob context get <row>` and note the decisions, tests, design
parts and work records linked to it. That is the work that needs a look, and the message names it.

## 3. Write each requirement

A requirement says what must be true, of what, in the owner's terms. Write each row you record, and
each added or changed statement in a later message, to these four tests, which `references/statements.md` shows with real examples:

1. **Not background.** Why the work is needed, or what is wrong today, is context, not a
   requirement.
2. **Not a method.** It says what must be true, never how to build it: no steps, formats, tools or
   components the owner didn't name as the requirement itself.
3. **Not narrower than the owner said.** Keep their scope; a requirement about "the solution" is not
   one about two skills.
4. **One requirement, with its subject.** Name what it is about ("the design files in the
   repository"); split a statement that holds two.

Use the owner's words where they gave them. The owner's decisions, such as a choice among options,
stay out of the rows: they are recorded as decisions.

## 4. Walk the gaps

Walk the gaps of a new request, and of each added or changed requirement in a later message, however
clear it looks. Gaps hide in what the request never mentions,
so walk past what it names. Write the walk down before the message, as a table with one row per
action and the columns thing, action, what the request says, and where it goes, in a file such as
`/tmp/confirm-walk.md` next to the message you will post. The walk stays out of the message.

1. **Name each thing the owner will see or touch** in what is being built: a channel, a page, a
   command, a file.
2. **List every action the owner can take on each one**, from what its platform offers, not from
   the request. Go through each of these and write a row for every one that applies: create it,
   open it, post in it, reply in each place a reply can go (such as a thread), edit, rename, move,
   share, leave, delete, archive, restore, run it twice, stop it half way, give it bad input, and
   what happens when it fails part way.
3. **For anything that grows**, such as a history, a list or a log, ask how much of it shows and in
   what form. A request that says "all" of a history still leaves open how a long one is shown.
4. **List what you would add that the owner did not ask for**, such as a default, a placeholder or
   a background job.
5. **For each row, check whether the request says what happens**, and sort it:

| What you found | Where it goes |
| --- | --- |
| The request says it, and a misreading would be costly: a name, a number, a limit, a behavior | A costly detail, repeated in the owner's terms |
| The request leaves it open, and it is about how the work is built: where something is stored, which part or mechanism does it, how it is tested | A design gap, listed for the design step: neither a question nor an assumption |
| The request leaves it open, and the answer would reshape the work or be costly to undo | A question |
| The request leaves it open, and a cheap, reasonable default exists | An assumption |
| Something you plan to add that the owner did not ask for | An assumption |
| An action that does not touch what is being built | Left out |

Sort a row by what it is about before you weigh what it costs. A question and an assumption are
always a requirement reading: what the owner gets, a business rule or the scope. A gap about how
the work is built is a design gap however costly it is to undo, and also when the request itself
says it is undecided, such as which store holds a setting or which service sends a message. The
design step makes that choice, and its review asks the owner when it changes what a user sees or is
costly to undo. Write each design gap in one line for the hand-over in §7, and keep it out of the
message, which neither asks nor assumes it.

Every other open row lands as a question or an assumption: an action the request leaves open is
never dropped silently. The questions come first, the ones that would reshape the work most at the
top, and the assumptions follow them in the same numbered list.

## 5. Write the message

Read `references/examples.md` before you write: it holds the accepted messages, a feature's, a
change's and a later correction's, with each part labelled.

**For a new request,** the parts, in this order. Leave out a part that has nothing in it.

1. **"Got it"**, so the owner knows what follows is your reading to check.
2. **The goal**, in one short sentence of your own words, never the request's sentences, so a
   wrong goal shows. It says only what the owner wants; what that involves goes in the costly
   details.
3. **The costly details**, after "As I read it:", as a short list. Repeat only what is costly to
   get wrong; the owner wrote the rest and holds it.
4. **The open items**, in one numbered list under one line such as "Five things your request
   doesn't say:", which counts them all: the questions first, then the assumptions. Every item is a
   requirement reading, about what the owner will see or be able to do, never about where something
   is stored, which file or document changes, or how it is built. With no gaps, there is no list.
   - **A question**, only for a gap that blocks or reshapes the work, is one sentence that names
     its two options in a few words and then the default by name: "Catching up a long session: the
     last 50 messages, or all of them? Going with the last 50." A question holds no condition ("If
     Slack refuses…") and no fallback; each of those is an assumption of its own. A requirement
     question the request itself leaves open for the owner gets the option you go ahead with too.
     This is the one place requirement questions are asked, so never say one is left open or will
     be asked later, in the design or elsewhere; when the request holds more than fit, ask the ones
     that reshape the work most and give the rest as assumptions.
   - **An assumption** is one fact in one sentence that starts "I'm assuming", with a number of its
     own, so the owner can change it by its number: "4. I'm assuming a `/rename` typed in the
     terminal doesn't rename the channel." Never two assumptions in one item, and never a sentence
     of assumptions after the list.
5. **What happens next**, in one plain sentence that names the next step itself and says a reply
   before then changes it, such as "Next I write a design doc for this, and a reply before then
   changes it." Never how the work will be split, ordered or built.

**For a later message,** the parts are "Got it" with how many requirements moved; one line per
dropped, changed or added requirement, a changed one with its id and new statement; any open
item the change opens, numbered as in a new request and each about what the owner will see or be
able to do; and a last line, "Recorded.", naming the work that needs a look. A gap the change opens
about how it is built or stored is a design gap here too: hand it over, and keep it out of the
message. Each line is a
requirement the owner stated: their message may hold several, and you add none of your own.
Unchanged requirements stay out; "the rest stand" covers them.
A later message is one line per requirement that moved, with none of a new request's parts: no
goal, no "As I read it", no next step, and no assumption the change does not open.
A requirement keeps its id beside what it says, such as "R1 (background: today's designs miss
information)": the id is how the owner finds the row again, and the text is what it holds.

Leave out background on today's system, headings, a restatement of every line, how you will build
it, how the work proceeds (pull requests, reviews, increments), out-of-scope lists, and "let me
know if you have questions".

**A change's message** is the short form and nothing else, whatever the walk found: no list, no
questions section, at most one default, in one or two lines starting with "Got it:": "Got it:
<the change>. Going ahead with <the one default> unless you say otherwise." It names the change
and at most one default, and nothing about tests, docs or how you will make it.

Write it for the owner, with the request (the ticket's body, or the owner's message) as what the
owner has read, and `references/job.md` as what the message is for; §6 has it read before it goes.

## 6. Send it twice

1. **Have it read, then post it.** Write the message to a file, and the request to a file of its
   own. For a feature's message, have the outside reader read it before it goes anywhere:
   `ob prose read <message file> --reads 3 --seen <request file> --job <skill dir>/references/job.md`. Answer
   what it flags by cutting first, then using plain words, and read again, at most
   three verdicts in all. A change's one or two lines get `ob prose check` alone. Then post the file
   on the work's ticket. On GitHub: `gh issue comment <n> -R <project.repo> --body-file
   <file>`, which prints the comment's link: keep it for the owner's task in §7. Posting it is part
   of the work, like posting proof, so it needs no separate yes.
2. **The chat reply.** Then write the same message, in full and word for word, as your reply text,
   with nothing before "Got it", before any other tool call. In chat the owner sees only your reply
   text, never the commands you run, the files you write or your thinking, so a message that
   exists only in the file or the comment never reaches them there. It is a reply of its own, not
   a progress note. The command center mirrors chat to Slack.
3. **Check.** For a feature, the outside reader must have read the file you posted; when it has
   not, read it now and post the corrected text as a new comment. Look at your own reply text since
   the comment was posted: it must hold the message
   from "Got it" to its last line. A tool call that showed the message does not count, and neither
   does a reply that says the message was posted or is "above". When it is missing, write it now.
4. **Check again at the end of the turn.** When your turn ends after recording, your last reply
   opens with the message again, from "Got it" to its last line, and adds at most one line about
   what was recorded. A report about the records in place of the message is the failure this check
   is for.

## 7. Record it

Right after sending, in the same turn, record what moved in the project's context graph, when there
is an area. Write it all in one file, `confirm.json`, and record it:

```bash
ob context record confirm.json
```

It writes everything or nothing: when it refuses, it says which node or link is wrong. Fix that and
run it again. The file is `{"session": "<the session of a relayed message>", "nodes": [...],
"links": [...]}`. A node is `{"type": ..., "id": ..., "text": ...}`, and a node of the owner's words
also holds `said` or `relayed`, and a requirement `area`: these are fields of the node, never of the
file. A link is `{"from": "<id>", "type": "<link>", "to": "<id>"}`. Write every text as plain sentences, for an engineer who reads it
once, months later, with nothing else open, and name each thing by what it is, not only by an id.

- **The owner's words**: a `GeneralContext` node with the id `<ticket>-S<n>`, the next free number.
  Its text says who said it, when and where, then the words: `The owner said, in a session on
  2026-12-06: "<words>"`. The node's `said` holds their words exactly as typed, and `record` refuses them unless
  a session of the project holds them word for word. For a Slack message the command center relayed
  to this session, give them as `relayed` instead, with the document's `session` this session. When
  `record` refuses both, because the session or the relay no longer holds the words, leave the words
  out and let the requirements rest on the ticket comment's link, named in the decision's text; each
  is then recorded as the agent's decision with a question, as defaults are below, so the owner is
  asked it.
- **Each added or changed requirement**: a `Requirement` node with its id, `area` the area, and its
  statement as its text. A changed requirement keeps its id, and its node replaces the old text.
  Link each one `RESTS_ON` the owner's words it comes from; it may rest on several.
- **A dropped requirement** whose `ob context get` showed nothing resting on it is removed: say so in
  the decision. One that a test or a decision still rests on stays until that work lets go of it,
  and the message names what holds it.
- **The decision of what moved**: a `GeneralContext` node with the id `<ticket>-D<n>`. Its text says
  what moved, naming each dropped requirement kept because something rests on it, then why, then
  "Decided by the owner on <date>." Link it `RESTS_ON` the owner's words, link each requirement it
  set `RESTS_ON` it, and link it `SUPERSEDES` the decision of the confirmation it corrects.
- **Each default** the message states, every question's option you go ahead with and every
  assumption, is a decision node of its own. Its text says the option, then the other option and
  why not, then the question the message asks the owner (for an assumption, whether it holds), then
  "Decided by the agent on <date>; nobody reviewed it." Link it `RESTS_ON` the requirement it is
  about. An owner reply that answers it is recorded as the owner's decision that `SUPERSEDES` it.
  Every decision this step records is about a requirement and says so; a design gap gets no record
  here.
- **The build's work record**, when there is a build: link each decision `MADE_IN` it, by its id.

When a write is refused, say so in one line in chat with the reason, and carry on.

Then carry on with the work, on the options you stated. Tell `/ob:build` the message, the comment's
link, the rows and `designGaps`, so the next step builds on them. `designGaps` is the list of the
gaps the walk sorted to the design step, one line each (an empty list when it found none), such as
"where the link between a session and its channel is kept". `/ob:build` passes it to the design
step in its arguments, and the design step makes each choice.

## When the design step returns requirement gaps

A gap the design step finds about what the owner gets, a business rule or the scope is a
requirement reading, so the owner reads it here and not in the design's review. `/ob:build` runs
this step once on all the gaps a design run returned (`requirementGaps` in its `result.json`), each
with the option the design step wrote into the requirements. Send them as one later message, each
gap a numbered item whose default is that option, and post it on the ticket. The design step already
recorded the requirements and each option as its decision with a question, so §7 records neither
again.

## When the owner replies

A reply that corrects the confirmation goes through this step again: what moved is computed against
the requirements you just recorded, and its decision supersedes the one it corrects. Tell `/ob:build` which part
of the work it changes: a requirement reworks from the design's `problem`, a choice inside the
design reworks that design field, and something already built reworks that increment.
