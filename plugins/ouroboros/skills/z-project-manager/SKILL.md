---
name: z-project-manager
description: Run by the command center's project manager in the background, never by the owner or a build. Records the decisions a build made, and the owner's answers and corrections, since its last sync, in the project's context graph.
user-invocable: false
---

# Record a build's decisions

The command center's project manager runs this skill in a headless session when a build changes stage
or one of its pull requests merges. The build itself records only its work record; this skill keeps
the project's context graph current with the decisions made along the way, so nobody has to dig them
out of the conversation later. Nobody reads a message from you: you record and end.

The argument is the path of a JSON file the project manager wrote:

```json
{
  "work": "<the build's work record id>",
  "since": "<ISO time of the last sync, or null for the first>",
  "until": "<ISO time the conversation below ends>",
  "messages": [
    { "from": "owner" | "build", "session": "<session id>", "at": "<ISO time>", "relayed": true | false, "text": "..." }
  ]
}
```

`messages` holds the owner's messages to the build, including those the supervisor relayed and their
answers to blockers, and the build's replies, without tool calls, from `since` to `until`.

## 1. Read the build

- `ob work get <work>`: its ticket, title, stage, requirements, designs, tasks and blockers.
- What is already recorded: `ob context get <work>` prints the build's work record in the graph with
  every decision made in it. Read each with `ob context get <id>`. A decision recorded there is never
  recorded again, including the ones the requirements confirmation recorded. When the graph doesn't
  hold the work record yet, nothing of this build is recorded.
- What the decisions rest on: `ob context context "<the build's title>"` prints the requirements and
  design parts the build is about, with their ids.

## 2. Find the decisions

Read `messages` in order and list each decision in them:

1. **A call the build made** about the requirements, the design or the implementation: a choice
   between options someone could reasonably have asked about, such as reading a requirement one way,
   choosing a component or a data shape, or cutting scope. Note what it chose, the options it set
   aside and why.
2. **A question the build decided itself**, because it didn't need the owner: what it took and why.
3. **The owner's answer** to a blocker's question, or to a question the build asked.
4. **The owner's feedback or correction** of a decision the build or the owner made earlier.

Leave out routine choices nobody would ask about (a variable name, the order of two steps), what the
build only plans, and anything already recorded. When the conversation holds no decision, record
nothing and end with the line `No decisions to record.`

## 3. Record them

Write every decision of this sync, and the owner's words they rest on, in one file, `decisions.json`
in the folder that holds the conversation file, the one place outside the project the session may
write, and record it:

```bash
ob context record <folder>/decisions.json
```

It writes everything or nothing: when it refuses, it says which node or link is wrong. Fix that and
run it again.

The file is `{"session": "<the session of a relayed message>", "nodes": [...], "links": [...]}`.

**The owner's words** are a node of their own, `{"type": "GeneralContext", "id": "<work>-S<n>", "text":
"...", "said": "<the owner's words>"}`, with `<n>` the next number after those already recorded. Its
text says who said it, when and where, then the words: `The owner said, in a session on 2026-12-06:
"<words>"`. `said` holds the words exactly as they were typed, and `record` refuses them unless a
session of the project holds them word for word. For a message the command center relayed, give them
as `relayed` instead, and `session` the session it reached. When `record` refuses both, leave the
words out and record the decision as the agent's reading of what the owner said.

**A decision** is `{"type": "GeneralContext", "id": "<work>-D<n>", "text": "..."}`. Write its text
as plain sentences, for an engineer who reads it once, months later, with nothing else open:

1. What was decided, in one sentence.
2. Why.
3. Each option set aside, and why not.
4. Who decided it and on what date, and who reviewed it, or that nobody did: "Decided by the agent
   on 2026-12-06; nobody reviewed it." or "Decided by the owner on 2026-12-06."

Name each thing the decision is about by what it is, not only by an id.

**Its links**, each `{"from": "<id>", "type": "<link>", "to": "<id>"}`:

- `MADE_IN` the build's work record, `<work>`;
- `RESTS_ON` the owner's words it rests on, and the requirement or design part it reads or changes;
- `SUPERSEDES` the decision it corrects, for a correction.

When `ob context get <work>` found no work record, add it as a node: `{"type": "WorkRecord", "id":
"<work>", "text": "<ticket>: <stage>"}`. `ob context sync` replaces it with its own copy when it next runs.

## 4. End

End with the line `Decisions recorded.` When a step fails, or you found decisions you can't record,
end with what failed as your last line, never with that line: the project manager then tries again
from the same point at the next sync, so the decisions aren't lost.
