## The agent tells you about each later change to what you agreed, when it finds it: review of the revised design for confirming your request

This is the review of pull request #578. The request behind it is issue GH-523, in two parts. The first part is the build map, a table in that issue that lists each task of a build, your role in it and the message the agent sends you. Step 6 of a build in that map is called Adapt. Its rows say what the agent does when a finding or your feedback changes something already agreed, and version 15 of the map added them. The second part is your answers in comment 7026828810. The design is compared with the earlier version on branch `gh-523/design-revision-review-step` at commit `fc0bdd6a`, the branch this pull request is stacked on. [The design's review doc](https://github.com/yiouli/pixie-swe/blob/gh-523/build-adapt-design/docs/request-confirmation/review.md) is on this pull request's own branch.

### Background

`/ob:build` has a design called "Request confirmation". Right after the agent decides how big your request is (a change, a feature or a larger product), it posts a short reply that opens with "Got it". That reply holds three things:

- its reading of your request;
- an either/or question for each point your request leaves open, with the option the agent goes ahead with unless you answer;
- the step it takes next.

The agent posts the same text in the chat and as a comment on the build's ticket. The build never waits for your answer. Two increments of that design are built and merged: #559 adds the confirmation right after the agent sizes the request, and #564 makes the design start from the confirmed reading.

**Today**, no design says what the agent does after that reply. If you reply to the "Got it" message, the agent redoes the build from the earliest step your reply affects. Later, the design step (the skill that writes a feature's design) may find a gap in the requirements. The agent then sends you all such gaps together in one message. Other things can come up mid-build: a design that can't work as written, a changed plan, or your own second thought. For those, the agent has no set way to tell you or to record them. Two earlier builds show what that leads to. They are GH-495, one project context store for every ob skill, and GH-496, `/ob:hello` setting up the tools behind each activity, each built as a stack of pull requests. In both, the places where the agent built something other than the design said were written down only in commit messages. Pull requests promised to "correct the design before this merges", and nobody checked that the agent kept those promises.

**The build map's rows for adapting asked for one rule.** Anything found at a later stage that differs from what was agreed goes through one step of the build, called Adapt, whether the agent or you found it. In this review, such a thing is called a change. The agent tells you about each change when it finds it. It says which option it goes ahead with and what that option affects. It sends this as one message in the chat and the same text as a ticket comment. The agent keeps going without waiting for you, even when the change goes against a decision you made earlier. The agent then records the change in three ways:

- A change to the requirements becomes a line, starting with its date, added under the confirmation on the ticket.
- A change to a design or a plan is made in the same pull request as the code that needs it.
- Each increment's review lists the changes made in that increment as decisions you can switch, and the close report at the end of the build lists every change.

In your answers you added four points:

- This holds whoever found the change, the agent or you.
- The message goes on the ticket too, for now.
- Each change gets its own message, at any hour.
- The agent goes ahead rather than waiting, because waiting could waste hours of agent work while a correction costs you only minutes.

What this pull request covers:

- Every Adapt row of the map is designed. Increments 3 to 6 will build them; this pull request builds none of them.
- **The design departs from your request in two places.** First, a design counts as agreed once the agent has sent it to you, not once you approve it. Second, when the agent makes a choice that no user and not you would ever notice, it reports the choice in the increment's review, not in a chat message.
- **There are five decisions for you:**
  - where this is designed;
  - what counts as agreed;
  - where the agent reports a choice nobody would notice;
  - how the dated line is added to the ticket;
  - whether your comments on an open design pull request count as a change.

### What you'll see

The message below is the design's example. It uses the ready channel from GH-413, the build that gave each session its own private Slack channel. That build kept one empty channel ready per project so that New session stayed one click, and you later found that ready channel confusing and filed GH-451 to replace it with a dialog. The wording of the message is not final: how a change message is worded is a separate piece of work on #523, a report of its own that is waiting for your review. The dates and pull request numbers below are examples.

**Before**, when the agent finds something mid-build that differs from what was agreed:

| Where | What you see |
| --- | --- |
| Chat | Nothing, unless the design step found a gap in the requirements. The agent sends all of those gaps together in one message |
| Ticket | Only the "Got it" confirmation |
| The increment's pull request | A decision for each place where the code departs from the design, if the agent wrote one down |
| The close report | No list of changes |

**After**:

| Where | What you see |
| --- | --- |
| Chat, and the same text as a new ticket comment | "A change to what we agreed on GH-413: New session opens a dialog asking for the opening message, and no empty ready channel is made, since you found the ready channel confusing. Going ahead with that, and with archiving the ready channels that exist. It changes the session channels' design and adds two increments." |
| The "Got it" comment on the ticket, which the agent edits | A new last line: "2026-11-19: no ready channel; New session opens a dialog" |
| The increment's pull request | Three things. The diff holds the design change. A comment holds a review of the revised design. The description lists the change as one decision. If you approve, the agent's choice stays; if you ask for the other option, the agent switches to it |
| The close report | Every change made since you were sent the agreed reading, design and plan. The ones you never replied to are marked |
| A choice that nothing agreed covers and that nobody would notice | No message. The increment's review names the choice and says why the agent made it |

### Different from your request

**A design counts as agreed once the agent has sent it to you, not once you approve it.** The build map's row for a design change (row 6.2) says a change is something that "differs from an approved design". The map also says that when you give feedback on something you haven't approved yet, you are sending it back, and the agent resubmits it; that feedback is not a change. This design instead counts three things as agreed as soon as you have them: the reading you confirmed, the design and the design's build plan. The reason is your role. The map sets your role on the confirmation and on designs as consulted: the agent does not wait for your answer, goes ahead with its own choice, and corrects course when you reply. So most designs are never approved before the agent builds increments on them. If only approved designs counted, a change to a design you haven't approved yet would leave no record anywhere. What you'll notice is that changes to a design still waiting for your review also reach you as change messages. The option the design dropped was to count only what you approved, which follows the map's row word for word. This is decision 2.

**A choice nobody would notice gets no message of its own.** The map's row for small adjustments (row 6.4) says the agent sends you "what it adjusted and why" as a notice. This design puts that notice in the increment's review instead. You told us that once the pull requests are out, you read them rather than the messages sent during the build. A chat message for every choice no one would notice would also cost you more attention than the choice itself. What you'll notice is fewer messages, and one line in each review for each such choice. The option the design dropped was one chat message for each choice, as the map's row says. This is decision 3.

### Your decisions

**1. Should this be designed beside the confirmation, or inside `/ob:build`'s main design?**

This decides where the next person who changes how `/ob:build` records and changes what you agreed will look for the design of that part.

- **Beside the confirmation, in `docs/request-confirmation/` (as designed, recommended).** The confirmation is where you and the agent first agree on the work, and Adapt is where that agreement later changes, so both belong in one design. Section 5.2 of `docs/ouroboros/design.md`, which describes the build flow, names the step, and increment 3 adds a link from there to this design. The cost is that `/ob:build`'s flow is described in two places.
- **In section 5.2 of `docs/ouroboros/design.md`.** The whole build flow would then be in one place. But that file is a single 26,000-word design. The design skill now keeps each design as a source file of separate fields and renders the docs from it. Revising the old file through the design skill would first move all 26,000 words into that new format, and this change would be lost among those edits.

My reason is that this way the change stays reviewable on its own, and the link from section 5.2 still leads to it. If you accept, the design stays where it is. If you ask for the other option, the agent moves it into section 5.2 after that file has been moved to the new format.

**2. Does a design count as agreed once the agent has sent it to you, or only once you approve it?**

This applies whenever the agent finds that something it is building differs from a design whose pull request you haven't approved yet.

- **Once sent (as designed, recommended).** Every difference from what you were shown gets a message and a record, whether you approved it or not. The cost is that changes to designs you haven't approved reach you as change messages, although the map would treat your feedback on those designs as sending them back.
- **Only once approved.** This follows the map's row word for word. But since you are consulted on designs rather than asked to approve them, the agent builds on most designs before you approve them. Changes to those designs would then get no message and no record until the increment's review.

My reason is that you set your role on designs to consulted, so counting only approved designs would leave most builds outside Adapt. If you accept, a design counts as agreed once sent. If you ask for the other option, Adapt covers only approved designs, and differences from unapproved designs show up only in the increment's review.

**3. Where does the agent report a choice that nothing agreed covers and that nobody would notice?**

This is about small choices the agent makes inside an increment that no user and not you would notice, such as how it splits a helper function.

- **In the increment's review, with the reason (as designed, recommended).** You read it where you approve the work, with no extra messages. The cost is that you hear of the choice only when the pull request is out.
- **One chat message for each choice, as the map's row says.** You hear right away. The cost is a stream of messages about choices that take minutes to redo.

My reason is that the map itself says the review is what you read once the pull requests are out. If you accept, the line stays in the review. If you ask for the other option, the agent also sends a chat message for each choice, without a ticket comment.

**4. How should the agent add the dated line for a requirement change under the confirmation?**

This applies to each change to the reading you confirmed. Each such change already gets its own ticket comment. The dated line is what lets you read what is agreed now in one place.

- **The agent edits the "Got it" comment and appends the line to it (as designed, recommended).** Read from top to bottom, the confirmation then shows what is agreed as it stands now. The cost is that GitHub sends no notification when a comment is edited, and the comment shows as edited. That GitHub detail comes from my own knowledge, not from the design. You are still notified through the change's own comment.
- **The agent posts a new comment for each dated line, as a reply under the confirmation.** The agent never edits its earlier comment. But what is agreed ends up spread across the ticket among the change messages, which is what the dated line was meant to avoid.
- **The agent adds no dated line, and the change's own comment is the record.** This needs fewer pieces. But no single place shows what is agreed now.

My reason is that the map's words, "a dated line under the requirements confirmation", read most directly as a line inside that comment. Showing what is agreed now in one place is the reason the map asks for the line. If you accept, the agent edits the comment. If you ask for another option, the agent posts new comments instead, or adds no line.

**5. When you comment on a design's own pull request while it is still open, is that a change?**

This is about the moment you review a design pull request, like this one, and push back on it.

- **No. Your comments send the design back, and the design step revises it and posts a review of what it revised (as designed, recommended).** This matches the map: when you give feedback on something you haven't approved yet, you are sending it back, and the agent resubmits it. You get no change message and no ticket comment.
- **Yes. Each comment is a change.** Every case is then handled the same way, with a message and a ticket comment for each comment. The cost is messages telling you about your own comments, on a pull request you are already reading.

My reason is that you are already in the pull request, and the review of the revision answers you there. If you accept, your comments send the design back. If you ask for the other option, the agent runs Adapt on each comment. There is one exception to keep in mind. With decision 2 as designed, a design counts as agreed once it is sent, but while its own pull request is open, your comments on it still send it back rather than count as changes.

### How the system changes

These are the parts of `/ob:build` involved after the confirmation. Each label on an arrow names the call one part makes, or what it passes on to the next part. In the diagrams, `requirementGaps` is the list of requirement gaps the design step hands back to `/ob:build`.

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

In the after diagram, two arrows share each of the numbers 5, 6 and 8, because they happen at the same point. Here is what moved. Every change found after the confirmation now goes through one new part, the Adapt step. Before, a requirement gap went into `/ob:build`'s one combined message, and anything else had no place to go. The design step gains a new way to run, called in-place mode, in which it changes a design inside another pull request instead of opening its own. The review step and the close report each list the changes again where you read them.

| Part | Before | After | Needed for |
| --- | --- | --- | --- |
| Adapt step (`z-communication-adapt`, new) | Did not exist | It decides which agreed record a change touches: the confirmed reading, the design or the plan. It posts one message to the chat and the same text to the ticket. For a requirement, it adds the dated line. For a design or plan change, it hands the change to the design step | The map's rows 6.1 to 6.4, which ask for one message per change, sent when the change is found, whoever found it, without waiting for you |
| `/ob:build` | It sent all of the design step's requirement gaps in one message, and a reply to the confirmation made it redo the build | Its skill text gains an Adapt section under each increment, and `/ob:build` runs the Adapt step on each change. Each requirement gap goes to the Adapt step on its own. Posting a change's message and its dated line no longer waits for your yes, which other messages to people need | One message per change, no waiting, and your answer "one message each, regardless of time" |
| Design step | It revised a design only in the design's own pull request, and its first round of questions to you could stop the build until you answered | In-place mode. The design step revises the design on the branch that holds it: the increment's branch once the design is on main, or the design pull request's branch while that pull request is open. It runs the design check against the repository once on the changed fields, posts the review of the revision, opens no pull request and asks you nothing | The map's row for a design change (row 6.2): the design changes in the same pull request as the code, so no pull request promises to correct it "before this merges" |
| Review step (`z-source-control-review`) | It wrote a decision for each place where the code departs from the design | It now writes each change made in the increment as the decision for that departure, so each change appears once. Each choice that nothing agreed covers is named, with the reason | The map's row for the increment's review (row 5.5), which asks for each change in the increment as a decision, and the notice that row 6.4 asks for |
| Close report (the report `/ob:build` writes when the build ends, in section 5 of its skill) | It had no list of changes | It lists every change since you were sent the agreed record, taken from the ticket's change comments and dated lines, and marks the ones you never replied to | The map's row for the close report (row 7.2), which asks for a list of every change |
| Confirm step | It posted the "Got it" comment | It still does. Its skill now also says that this comment is the one the Adapt step adds dated lines to | The dated line under the confirmation, from the map's row for a requirement change (row 6.1) |
| Fake `gh` used by the evals | It stored no comments | It stores comments with ids, lists them, and keeps an edited comment's new text | The evals for increments 3 to 6 |
| Design's goals | Three goals were separate. One said you can check the agent's reading in under a minute ("A reading checked in under a minute"). One said every confirmation has the same parts in the same order ("One confirmation shape"). One said the reading is also posted on the ticket ("The reading on the ticket") | The first two are merged into one goal. The goal about the ticket is merged into a new goal: what was agreed, as written down, matches what is built | **Not needed for GH-523's Adapt rows.** It only rewords goals that already existed, so it could move to its own pull request and stay out of the first merge |
| `docs/ouroboros/design.md` | Section 5.2 described the build flow without Adapt | In increment 3, section 5.2 (the build flow) and section 6.6 (the communication skills) name the Adapt step and link to this design | Decision 1, where this is designed |

ob splits the work between its skills, and that split still holds. The Adapt step, which is a new communication skill, words and posts the messages. The design step makes design changes. The review step writes pull request text. `/ob:build` only decides when each of them runs.

These are the calls between the parts, numbered as in the after diagram:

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

In that list, "one check round" means one pass of the design check against the repository, and "no AskUserQuestion" means the design step opens no question dialog for you.

### Effects beyond the request

| Where | What you'd notice |
| --- | --- |
| The ticket | More comments, one per change, at any hour. The "Got it" comment shows as edited each time a requirement changes |
| Messages sent without your yes | The agent posts change messages and dated lines without asking, as it already does for the confirmation. Every other message to people still waits for your yes |
| Design choices the design step would normally ask you about | In in-place mode, the design step asks you nothing. It makes the choice itself and states it in the change's message, and you can switch it |
| A design pull request that is still open | When the agent finds a design change then, the change lands on the design pull request's branch, not the increment's branch. The review of that revision then appears on the design pull request |
| A change found before the increment's draft pull request exists | The Adapt step posts the review of the revision when the draft opens |
| The requirement gaps the design step finds | Each gap gets one message and one dated line, in place of the one combined message |
| Other trackers | On Linear or Jira, the Adapt step comments and edits comments with that tracker's own tools. With no tracker, the message goes only to the chat, and the increment's review records the change |
| A design still written as one older `design.md` file | A change edits that file as it is. The agent moves it into the new source format only when it revises the whole design |
| A ticket with no "Got it" comment | This happens, for example, for a build started before increment 1 was merged, or for a product surface, a large build whose requirements come from a PRD, designs or a prototype. The design does not say what happens to the dated line then. That gap is something I noticed while reading the design; the design itself does not mention it |
| Rollback | This pull request changes documents only. Increments 1 and 2, already built, keep working as before |
| Unchanged | Several things stay as they are. The "Got it" message keeps its shape and length. The design step's first round of questions stays the same. So do the questions about proving work on real services, asked once per machine. Product surfaces keep their own intake step, which reads their sources |

### Your request, checked

"Designed" below means the design covers it. This pull request builds none of it.

| Asked | Result |
| --- | --- |
| Anything found later that differs from what was agreed goes through Adapt the same way, whoever found it | Designed, with "agreed" meaning sent to you (decision 2) |
| A change to the requirements: the agent sends the change, its choice and the effect on designs and plans, when it finds it, one message per change, in chat and as a ticket comment | Designed |
| The agent adds the requirement change as a dated line under the confirmation on the ticket | Designed, by editing the confirmation comment (decision 4) |
| A change to a design: the agent sends the change, its cause, its choice and the effect on increments already built, and changes the design in the same pull request as the code | Designed, through the design step's in-place mode |
| A change to a plan: the agent sends the new plan and what it costs, and changes it in the same pull request as the code | Designed for the build plan inside a design. The design of the execution plan, the agent's plan for the whole job, is a separate piece of work on #523 (the map's task 2.1) |
| A choice that nothing agreed covers and that nobody would notice: the agent says what it adjusted and why | Designed, in the increment's review rather than in a message (decision 3) |
| The agent keeps going, even against a decision you made earlier | Designed |
| On the ticket too, for now, and one message for each change, at any hour | Designed |
| Each increment's review lists its Adapt changes as decisions | Designed, to be built in increment 5 |
| The close report lists every change since agreement, marking the ones you never replied to | Designed, to be built in increment 6. The rest of the close report is a separate piece of work on #523 (the map's task 7.2) |
| When you give feedback on something you haven't approved yet, you are sending it back, and that is not a change | Designed for a design's own pull request (decision 5) |
| The wording of the message is kept separate from this change to how the build works | Designed. The wording is left to its own piece of work, and this design fixes when the message is sent, where it goes and what it carries |

### After you approve

The agent builds it in four increments, each with an eval that fails before the increment's code exists. The first increment is the Adapt step itself, with the design step's in-place mode, and it is tested on GH-413's ready channel. The second sends the design step's requirement gaps one by one. The third lists the changes as decisions in the increment's review. The last adds the list of changes to the close report.
