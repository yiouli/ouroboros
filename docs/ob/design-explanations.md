# Design explanations

ob explains a build's design to the owner so they can make the call in front of them: approve a pull
request, settle a requirement, or pick between two options. A background agent writes the explanation;
the build never waits for it.

```mermaid
flowchart LR
  subgraph build["/ob:build session"]
    B3["Design step"] -->|"brief"| X
    B5["PR ready"] -->|"brief + diff"| X
    B3 -.->|"carries on at once"| B4["Tasks, building"]
  end
  subgraph any["Any session (the practices)"]
    Q["Owner asks why"] --> A["Answer in the reply<br/>(table or example first)"]
    A -.->|"too big for a reply"| X
  end
  X["design-explainer agent<br/>(background)"] -->|"ob records save"| R[("ob-records<br/>docs/&lt;area&gt;/")]
  B3 -->|"work_design: change doc URL"| S["Supervisor's Slack report<br/>and dashboard"]
  R -->|"Design: link"| P["PR description"]
```

## What gets written

| File on ob-records | What it holds | Changes how |
| --- | --- | --- |
| `docs/<area>/<part>.md` | The part as it is: its pieces, flows, data and why it is built this way | Rewritten in place each time the part changes, so it is always true of the code |
| `docs/<area>/changes/<date>-<slug>.md` | One build's change: before and after, the owner's decisions, effects outside the request | Written when the build designs, brought up to what was built when its PR is ready |

A project without an `ob-records` branch gets the same two files in its docs folder, committed with the
build's pull request.

## The brief

The build hands the agent a few lines and points at the rest:

```text
area: ob
part: design-explanations
change: 2026-12-14-design-explainer
request: "bring back the system-design and design revision skills ... help the human understand"
work: 2026-12-14-build-9
diff: origin/main...feat/design-explainer          (at PR ready)
design: |
  the build's own notes: the parts, the flow, the data,
  and each call with the options it weighed
```

The agent reads the request, the work record (`ob work get`), the project's context (`ob context
context`) and the diff, then writes both files at the paths the brief names. The build records the change doc's URL with
`work_design` when it hands off, since it chose the path, so its steps stay the same whether the agent
finishes early, late or never. The link can lead nowhere for the few minutes before the doc lands.

## How it explains

The skill `ob:z-communication-design` picks the picture for what the reader must see:

| The reader must see | Shown as |
| --- | --- |
| Which parts exist and where they run | Flowchart grouped by machine or process |
| Who calls whom, in what order | Sequence diagram |
| What states something goes through | State diagram |
| What the user sees | Mock screen, or a Before/After table |
| What goes in and what comes out | Table of real example values |
| A data shape | One real sample (JSON, YAML), not a description of it |
| A choice | Table: option, what you get, what it costs, costly to undo or not |
| A change | The same diagram before and after |

Prose holds only what a picture can't: a reason, a risk, what is not proven.

## Why it is built this way

- **Outside the build.** Explaining serves the owner's understanding, not the code, so the build hands
  it off and keeps going. An explainer that fails costs a missing doc, never a stalled build.
- **No checks.** No reviewer reads the docs before the owner does. The earlier design writer ran three
  readers per doc and still read as walls of text; the owner chose to start with none and add one only
  if the docs need it.
- **Two files.** The lasting doc answers "what is it"; reading it from a pile of change docs plus the
  code invites misreading. The change doc answers "what do I decide now".
- **The rule for a "why" is in the practices.** Every session gets the practices; sessions asked
  "why" did not load a skill for it on their own.
- **No bookkeeping.** The context graph records the build's decisions and reasons from its sessions on
  its own, so nothing is written for the explainer's sake.
