## A difference found later becomes a change told when found: review of the revised request confirmation

PR #578 · request GH-523 (the build map's Adapt rows, version 15, and your answers in comment 7026828810) · compared with the design on `gh-523/design-revision-review-step` at `fc0bdd6a` · [the design's doc](https://github.com/yiouli/pixie-swe/blob/gh-523/build-adapt-design/docs/request-confirmation/review.md)

### Background

`/ob:build` has a design called "Request confirmation". Right after it sizes your request, the agent posts a short "Got it" reply: its reading of the request, the gaps as either/or questions with the option it goes ahead with, and what comes next. The same text goes to the chat and as a comment on the build's ticket. The build never waits for an answer. Two increments of that design are built and merged (#559 and #564).

**Today**, nothing designs what happens after that. If you reply to the "Got it" message, the build reworks from the earliest point your reply touches. A requirement gap the design step finds later goes to you in one combined message. Anything else found mid-build, such as a design that can't work as written, a changed plan or your own second thought, has no path. The GH-495 and GH-496 stacks show what that leads to: departures stayed in commit messages, and promises to "correct the design before this merges" went unchecked.

**The build map's Adapt rows asked** that anything found at a later stage that differs from what was agreed go through one step, Adapt, whoever found it. The agent tells you each difference when it finds it, with the choice it goes ahead with and its effect, in one message in the chat and as a ticket comment. It keeps going without waiting, even against your own earlier decision. A requirement change becomes a dated line under the confirmation on the ticket. A design or plan change is made in the same pull request as the code that needs it. Each increment's review carries its changes as decisions, and the delivery lists every change. In your answers you added that this holds whoever found it, goes on the ticket too for now, is one message each at any hour, and goes ahead by opportunity cost.

- Every Adapt row is designed. Increments 3 to 6 build it; none is built in this pull request.
- **Two differences:** a design counts as agreed once it has been sent to you, not once you approve it; and a choice nobody would see gets its notice in the increment's review, not in a chat message.
- **Five decisions for you:** where this is designed; what counts as agreed; where the notice for a choice nobody would see goes; how the dated line is written; and whether your comments on an open design pull request count as a change.

### What you'll see

The message is the design's example for GH-451's ready channel. Its wording is not final: the wording of a change's message is its own activity on #523, in your other review. The dates and pull request numbers below are examples.

**Before**, a difference found mid-build:

| Where | What you see |
| --- | --- |
| Chat | Nothing, unless it is a requirement gap from the design step. Those all come in one message |
| Ticket | Only the "Got it" confirmation |
| The increment's pull request | A decision for each departure from the design, if the agent wrote one down |
| The delivery | No list of changes |

**After**:

| Where | What you see |
| --- | --- |
| Chat, and the same text as a new ticket comment | "A change to what we agreed on GH-413: New session opens a dialog asking for the opening message, and no empty ready channel is made, since you found the ready channel confusing. Going ahead with that, and with archiving the ready channels that exist. It changes the session channels' design and adds two increments." |
| The "Got it" comment on the ticket, edited | A new last line: "2026-11-19: no ready channel; New session opens a dialog" |
| The increment's pull request | The design change in its diff, a review of the design revision as a comment, and the change as one decision: approving keeps it, a correction switches it |
| The delivery | Every change since agreement, with the ones you never answered marked |
| A choice nothing agreed covers, that nobody would see | No message. The increment's review names it, with why |

### Different from your request

**A design counts as agreed once it has been sent to you, not once you approve it.** Row 6.2 says "differs from an approved design", and the map says feedback on something you haven't approved is you sending it back, not a change. The design counts the confirmed reading, the design and its plan as agreed once you have them. The reason is that your role on the confirmation and on the designs is consulted, so most designs are never approved before increments are built on them. If only approved designs counted, a change to a design you haven't approved yet would leave no record anywhere. What you'll notice: changes to a design still waiting for your review come to you as change messages too. The option dropped was counting only what you approved, which follows the row word for word. This is decision 2.

**A choice nobody would see gets no message of its own.** Row 6.4 sends "what it adjusted and why" as a notice to you. The design puts that notice in the increment's review instead. You read the pull requests rather than the messages sent during the build, and a chat message for every choice no one would see would cost you more attention than the choice itself. What you'll notice: fewer messages, and a line in each review for each such choice. The option dropped was one chat message each, as the row says. This is decision 3.

### Your decisions

**1. Should this be designed beside the confirmation, or inside `/ob:build`'s main design?**

This is about where the next person changing how `/ob:build` handles agreement looks for its design.

- **Beside the confirmation, in `docs/request-confirmation/` (as designed, recommended).** The confirmation creates the agreement, and Adapt changes it, so both live in one design. `docs/ouroboros/design.md` section 5.2 names the step and increment 3 links it here. The cost: `/ob:build`'s flow is described in two places.
- **In `docs/ouroboros/design.md`, section 5.2.** One place for the whole build flow. But that is a single 26,000-word file, and revising it through the design skill first converts all of it into a new source, which would bury this change in the conversion.

My reason: the change stays reviewable on its own, and the link from section 5.2 still leads there. Accepting keeps the design where it is; a correction moves it into section 5.2 after that file is converted.

**2. Does a design count as agreed once you've been sent it, or only once you approve it?**

This applies whenever the agent finds that something it is building differs from a design whose pull request you haven't approved.

- **Once sent (as designed, recommended).** Every difference from what you were shown gets a message and a record, approved or not. The cost: changes to unapproved designs reach you as change messages, which the map would treat as sending back.
- **Only once approved.** Follows row 6.2 word for word. But under the consulted role most designs are built on before you approve them, so their changes would have no message and no record until the review.

My reason: you set designs as consulted, so "approved" would leave most builds outside Adapt. Accepting keeps "sent"; a correction limits Adapt to approved designs and leaves differences from unapproved ones to the increment's review.

**3. Where does the notice go for a choice that nothing agreed covers and nobody would see?**

This is about small choices the agent makes inside an increment, such as how a helper is split, that no user and not you would notice.

- **In the increment's review, with why (as designed, recommended).** You read it where you approve, with no extra messages. The cost: you hear of it only when the pull request is out.
- **One chat message each, as row 6.4 says.** You hear right away. The cost: a stream of messages about choices that cost minutes to redo.

My reason: the map itself says the review is what you read once the pull requests are out. Accepting keeps the review line; a correction adds a chat message per choice, without a ticket comment.

**4. How should a requirement change's dated line be written under the confirmation?**

This applies to each change to the confirmed reading. The change already gets its own ticket comment; the dated line is what keeps the agreement readable in one place.

- **Append it to the "Got it" comment by editing that comment (as designed, recommended).** The confirmation reads top to bottom as the agreement as it stands. The cost: GitHub sends no notification for an edit (my own knowledge of GitHub, not something the design says), and the comment shows as edited. You are still notified through the change's own comment.
- **A new comment for each dated line, replying under the confirmation.** No edits to the agent's earlier comment. But the agreement ends up spread across the ticket among the change messages, which is what the dated line was meant to avoid.
- **No dated line; the change's comment is the record.** Fewer moving parts. But no single place shows what is agreed now.

My reason: "a dated line under the requirements confirmation" reads most directly as a line in that comment, and one place showing the current agreement is what the row is for. Accepting keeps the edit; a correction switches to new comments, or drops the line.

**5. Are your comments on a design's own open pull request a change?**

This is the moment you review a design pull request, such as this one, and push back on it.

- **No: they send the design back, and the design step revises it with a review of the revision (as designed, recommended).** This matches the map: feedback on something you haven't approved yet is you sending it back, and the agent resubmits it. No change message and no ticket comment.
- **Yes: each comment is a change.** Same handling everywhere, with a message and a ticket comment for each. The cost: messages telling you about your own comments, on a pull request you are already reading.

My reason: you are already in the pull request, and the review of the revision answers you there. Accepting keeps it as sending back. A correction runs Adapt on each comment. Note that with decision 2 as designed, the design pull request is the one place where "sent" does not yet mean agreed.

### How the system changes

These are the parts of `/ob:build` involved after the confirmation. The labels on the connections are the calls and the files each part passes on.

Before:

```mermaid
flowchart TD
  owner(("You"))
  build["/ob:build"]
  confirm["Confirm step"]
  design["Design step"]
  impl["Implement"]
  rev["Review step (pull request)"]
  ticket[("Build's ticket")]
  build -->|"1 confirm the request"| confirm
  confirm -->|"2 Got it: chat and comment"| ticket
  build -->|"3 design a feature"| design
  design -->|"4 requirementGaps"| build
  build -->|"5 one message, all gaps"| owner
  owner -.->|"6 reply to Got it: rework"| build
  build -->|"7 each increment"| impl
  impl -->|"8 decision per departure"| rev
```

After:

```mermaid
flowchart TD
  owner(("You"))
  build["/ob:build"]
  confirm["Confirm step"]
  design["Design step"]
  impl["Implement"]
  adapt["Adapt step (new)"]
  rev["Review step (pull request)"]
  ticket[("Build's ticket")]
  close["Close report"]
  build -->|"1 confirm the request"| confirm
  confirm -->|"2 Got it: chat and comment"| ticket
  build -->|"3 design a feature"| design
  design -->|"4 requirementGaps, one by one"| adapt
  impl -->|"5 a difference found"| adapt
  owner -.->|"5 a difference you raise"| adapt
  adapt -->|"6 one message"| owner
  adapt -->|"6 the same text: gh issue comment"| ticket
  adapt -->|"7 dated line: PATCH the Got it comment"| ticket
  adapt -->|"8 design or plan change: in-place mode"| design
  design -->|"8 revised source and its review, on the branch"| rev
  impl -->|"9 each change as one decision"| rev
  ticket -->|"10 change comments and dated lines"| close
```

What moved: everything found after the confirmation now goes through one new part, the Adapt step, instead of the build skill's combined message or nowhere. The design step gains a mode where it changes a design inside another pull request. The review step and the close report read the changes back.

| Part | Before | After | Needed for |
| --- | --- | --- | --- |
| Adapt step (`z-communication-adapt`, new) | Did not exist | Sorts a difference by the record it changes, posts one message to the chat and the ticket, writes the dated line for a requirement, and hands a design or plan change to the design step | Rows 6.1 to 6.4: one message per difference, when found, whoever found it, never waited on |
| `/ob:build` | Sent the design step's requirement gaps in one message; a reply to the confirmation reworked the build | An Adapt subsection under each increment runs the step on each difference; each requirement gap goes to the step on its own; posting a change's message and dated line needs no yes | One message per difference; no waiting; your answer "one message each, regardless of time" |
| Design step | Revised a design only in its own pull request; its first ask could stop for your answers | In-place mode: revises the design on the branch that holds it (the increment's branch once the design is on main, the design pull request's branch while that is open), runs one repository check round on the changed fields, posts the review of the revision, opens no pull request, asks you nothing | Row 6.2: the design changed in the same pull request as the code, never "corrected before this merges" |
| Review step (`z-source-control-review`) | A decision for each departure from the design | Each change made in the increment is that decision, listed once; each choice nothing agreed covers is named with why | Row 5.5: each Adapt change in the increment as a decision; row 6.4's notice |
| Close report (`/ob:build` §5) | No list of changes | Lists every change since agreement from the ticket's change comments and dated lines, marking the unanswered ones | Row 7.2's list of every change |
| Confirm step | Posted the "Got it" comment | Same; its skill now says that comment is the one Adapt adds dated lines to | The dated line under the confirmation (row 6.1) |
| Fake `gh` used by the evals | No comment store | Keeps comments with ids, lists them, and keeps an edited body | The evals for increments 3 to 6 |
| Design's goals | "A reading checked in under a minute" and "One confirmation shape" were two goals; "The reading on the ticket" was its own goal | Merged into one goal each with the later-change goals | **Not needed for GH-523's Adapt rows** for the first merge: it rewords existing goals. It can move to its own pull request |
| `docs/ouroboros/design.md` | Section 5.2 described the build flow without Adapt | Sections 5.2 and 6.6 name the Adapt step and link this design, in increment 3 | Decision 1: where this is designed |

The division of work holds: the wording and posting of messages sit in the new communication step, design changes stay in the design step, and pull request text stays in the review step. `/ob:build` only decides when each runs.

The calls between parts, keyed to the diagram:

```diff
  /ob:build → design step → /ob:build
  requirementGaps                                  step 4, as before
- one combined message to you                      before step 5
+ each gap handed to the Adapt step                step 4

+ /ob:build → Adapt step                            step 5
+ (the difference, who found it, the increment in progress)

+ Adapt step → ticket                               steps 6 and 7
+ gh issue comment <n> --body-file <file>           step 6, prints #issuecomment-<id>
+ gh api repos/<repo>/issues/<n>/comments           step 7, finds the comment opening "Got it"
+ gh api -X PATCH repos/<repo>/issues/comments/<id> -F body=@<file>    step 7, appends "<date>: <the change>"

+ Adapt step → design step, in-place mode           step 8
+ on the branch that holds the design; one check round; review posted on that increment's pull request; no AskUserQuestion

  Review step                                       step 9
  decision per departure from the design
+ an Adapt change is that departure, listed once
+ each choice nothing agreed covers, named with why
```

### Effects beyond the request

| Where | What you'd notice |
| --- | --- |
| The ticket | More comments: one per change, at any hour, and the "Got it" comment shows as edited when a requirement changes |
| Messages without a yes | Change messages and dated lines go out without asking, as the confirmation does. Other messages to people still wait for a yes |
| Hard calls inside a change | The in-place design mode asks you nothing: a hard call becomes the choice the change's message states, which you can switch |
| A design pull request still open | A design change found then lands on the design pull request's branch, not the increment's, so the review of that revision appears on the design pull request |
| A change found before the increment's draft pull request exists | The review of the revision is posted when the draft opens |
| The design step's gaps | The one combined message is replaced by one message and one dated line per gap |
| Other trackers | On Linear or Jira the step comments and edits with that tracker's tools. With no tracker, the message goes to the chat only and the change is recorded in the increment's review |
| An older single-file `design.md` | Edited in place by a change; it is only converted to a source on a full revision |
| A ticket with no "Got it" comment | For example a build started before increment 1, or a surface. The design does not say what the dated line does then; that gap is my reading, not the design's |
| Rollback | This pull request changes documents only. Increments 1 and 2, already built, behave as before |
| Unchanged | The "Got it" message, its shape and length, the design step's first ask, the live-proof questions, and surfaces, which keep their own intake |

### Your request, checked

| Asked | Result |
| --- | --- |
| Anything found later that differs from what was agreed goes through Adapt the same way, whoever found it | Done, with "agreed" meaning sent (decision 2) |
| A requirement difference: the change, the choice and its effect on designs and plans, sent when found, one message per difference, in chat and as a ticket comment | Done |
| The requirement change added as a dated line under the confirmation on the ticket | Done, by editing the confirmation comment (decision 4) |
| A design difference: the change, its cause, the choice and its effect on built increments; the design changed in the same pull request as the code | Done, through the design step's in-place mode |
| A plan difference: the new plan and what it costs, changed in the same pull request as the code | Done for the design's build plan. The execution plan's own design is task 2.1's activity |
| A choice nothing agreed covers that nobody would see: what it adjusted and why | Done, in the increment's review rather than a message (decision 3) |
| The agent keeps going, even against your own earlier decision | Done |
| On the ticket too, for now; one message each, at any hour | Done |
| Each increment's review carries its Adapt changes as decisions | Done, increment 5 |
| The delivery lists every change since agreement, marking the ones never answered | Done, increment 6. The rest of the delivery is task 7.2's activity |
| Feedback on something you haven't approved is sending it back, not a change | Done for a design's own pull request (decision 5) |
| The message format kept separate from the process change | Done: the wording is left to its own activity, and this design fixes when, where and what it carries |

### After you approve

It's built in four increments, each with an eval that fails first. First the Adapt step itself, with the design step's in-place mode and GH-413's ready channel as the test case. Then the design step's gaps sent one by one, then the changes as decisions in the increment's review, and last the list of changes in the delivery.

