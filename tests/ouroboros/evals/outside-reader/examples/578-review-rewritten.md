## Review of the revised design: the agent tells you right away when something differs from what you agreed

This reviews pull request #578, which revises the design of how `/ob:build` confirms your request ([the design's review doc](https://github.com/yiouli/pixie-swe/blob/gh-523/build-adapt-design/docs/request-confirmation/review.md)). It answers issue #523, where you wrote a table of what the agent tells you at each stage of a build (called your build table from here on), and [your answers](https://github.com/yiouli/pixie-swe/issues/523#issuecomment-7026828810) to my questions on it.

### Background

Today, right after `/ob:build` decides how big your request is, the agent posts a "Got it" reply with how it reads your request, in the chat and on the build's ticket, and goes on without waiting for you.

Nothing says what happens after that reply. When the design step finds a gap in your requirements, you get all such gaps in one message. Anything else the agent finds mid-build, such as a design that cannot work as written or a plan that has to change, reaches you nowhere. In two recent builds, the agent built some things differently from its design and wrote that down only in commit messages.

### What this revision does

Anything found during a build that differs from what you agreed now reaches you the same way, whether you, the agent or a check found it. The agent sends you one message for each difference, as soon as it finds it, in the chat and as a ticket comment. The message says what changed, what the agent is going ahead with, and what that affects. The agent does not wait for your answer, even when the change goes against something you decided earlier.

- A change to your requirements also adds a dated line to the "Got it" comment, so that comment always shows what is agreed now.
- A change to a design or a plan is made in the same pull request as the code that needs it.
- Each increment's pull request lists its changes as decisions you approve or send back.

This pull request changes documents only. Four later pull requests build it.

### What you'll see

Here is a made-up example: in a build of one Slack channel per session, you said the empty channel that waits for each new session was confusing.

| Where | Before | After |
| --- | --- | --- |
| Chat, and the same text as a new ticket comment | Nothing | "A change to what we agreed: New session opens a dialog asking for the opening message, and no empty channel is made for it. Going ahead with that, and with archiving the empty channels that exist. It changes the session channels' design and adds two increments." |
| The "Got it" comment | Unchanged | A new last line: "2026-11-19: no empty channel; New session opens a dialog" |
| The increment's pull request | A decision for each departure from the design, if the agent wrote one down | The design change in the diff, listed as a decision you approve or send back |
| The close report | No list of changes | Every change since you agreed, with the unanswered ones marked |
| A small choice nobody would notice, such as how a helper is split | Nothing | No message; the increment's pull request names it, with why |

The wording of these messages is not final.

### Where it differs from your request

**A design counts as agreed once you have been sent it, not once you approve it.** Your build table speaks of differences from an approved design. But you asked to be consulted on designs rather than to approve them first, so most designs are built on before you approve them. If only approved designs counted, a change to most designs would leave no message and no record. With this revision, you also get change messages about designs still waiting for your review.

**A small choice nobody would notice gets a line in the increment's pull request, not a chat message.** Your build table asks for a notice of what the agent adjusted and why. You read the pull requests, and a chat message for every such choice would cost you more attention than the choice.

Both are decisions for you, below.

### Your decisions

Each decision lists the option the design takes first. Approving the pull request accepts it; a comment switches it to the other option.

**1. Where should this be designed?**

- **Beside the confirmation, in `docs/request-confirmation/` (as designed).** The "Got it" reply sets what is agreed and the new step changes it, so both belong in one design. The main design of `/ob:build` links to it. The cost is that the build's flow is described in two places.
- **Inside `/ob:build`'s main design (`docs/ouroboros/design.md`).** One place for the whole flow. But that file is 26,000 words. Revising it would first convert all of it to the newer design format, and this change would be lost inside that conversion.

**2. Does a design count as agreed once you have been sent it, or only once you approve it?**

- **Once sent (as designed).** Every difference from what you were shown gets a message and a record. The cost is messages about designs you have not approved yet.
- **Only once approved.** Matches your build table word for word. But most designs are built on before you approve them, so their changes would have no message and no record until you review the pull request.

**3. Where does the agent tell you about a small choice nobody would notice?**

- **In the increment's pull request, with why (as designed).** You read it where you approve. You hear of it only when the pull request is out.
- **One chat message each.** You hear right away, at the cost of many messages about choices that take minutes to redo.

**4. How is a requirement change added under the "Got it" comment?**

- **By editing that comment to add a dated line (as designed).** The comment then reads top to bottom as what is agreed now. GitHub sends no notification for an edit, but the change's own comment notifies you.
- **As a new reply under it.** The agent's earlier comment stays untouched, but what is agreed ends up spread across the ticket.
- **Not at all.** The change's own comment is the only record, and no single place shows what is agreed now.

**5. When you comment on a design's own open pull request, is that a change?**

- **It sends the design back (as designed).** The design step revises the design and posts a review of that revision. This matches your build table, and you get no change message about your own comment.
- **Each comment is a change**, with a message and a ticket comment, about a pull request you are already reading.

### How the system changes

```mermaid
flowchart TD
  owner(("You"))
  build["/ob:build"]
  confirm["Confirm step"]
  design["Design step"]
  impl["Implement"]
  adapt["New: the step for changes"]
  rev["Review step (pull request)"]
  ticket[("Build's ticket")]
  close["Close report"]
  build --> confirm
  confirm -->|"Got it"| ticket
  build --> design
  design -->|"each requirement gap"| adapt
  impl -->|"a difference found"| adapt
  owner -.->|"a difference you raise"| adapt
  adapt -->|"one message"| owner
  adapt -->|"the same text, and the dated line"| ticket
  adapt -->|"a design or plan change"| design
  design -->|"the revised design and its review"| rev
  impl -->|"each change as one decision"| rev
  ticket -->|"every change"| close
```

| Part | Before | After |
| --- | --- | --- |
| The new step for changes | Did not exist | Sends one message per difference to the chat and the ticket, adds the dated line for a requirement, and hands a design or plan change to the design step |
| `/ob:build` | Sent the design step's requirement gaps in one message | Runs the new step on each difference, without asking first |
| Design step | Revised a design only in its own pull request, and could stop to ask you | Can also revise a design on the branch that is building it, posts a review of that revision there, and asks you nothing |
| Review step | Listed a decision for each departure from the design | Lists each change as one decision, and names each small choice with why |
| Close report | No list of changes | Lists every change from the ticket, marking the unanswered ones |

This pull request also rewords the design's existing goals. Your request does not need that, and it could move to a pull request of its own.

### Effects beyond your request

- The ticket gets more comments: one per change, at any hour. The "Got it" comment shows as edited when a requirement changes.
- When a change raises a question only you could answer, the design step does not stop to ask. The change's message states the option it went ahead with, which you can switch.
- When the design's own pull request is still open, a design change lands there, so its review appears on the design pull request.
- On a ticket with no "Got it" comment, such as a build started before that reply existed, nothing says where the dated line goes. I noticed this gap myself; the revision does not cover it.
- Rolling back this pull request changes documents only. The confirmation already built works as before.

### Your request, checked

| You asked for | Result |
| --- | --- |
| Every later difference from what was agreed handled the same way, whoever found it | Done, with "agreed" meaning sent (decision 2) |
| A requirement change sent when found, one message each, in chat and on the ticket | Done |
| A dated line under the confirmation | Done, by editing the "Got it" comment (decision 4) |
| A design or plan change made in the same pull request as the code | Done |
| A notice for a small choice nobody would notice | Done, in the increment's pull request (decision 3) |
| The agent keeps going, even against your earlier decision | Done |
| Each increment's pull request lists its changes as decisions | Done, in a later pull request of this build |
| The close report lists every change, marking the unanswered ones | Done, in a later pull request of this build |
| Feedback on something you have not approved sends it back | Done for a design's own pull request (decision 5) |
| The messages' wording decided apart from this design | Done |
