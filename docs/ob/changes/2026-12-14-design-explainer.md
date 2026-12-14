# Design explanations come back, outside the build

Design doc: [Design explanations](../design-explanations.md)

## Before and after

```mermaid
flowchart LR
  subgraph before["Before (pixie-swe until 2 Dec)"]
    direction TB
    r1["Requirement rows"] --> d1["Decision record per call"] --> y1["design.yaml"]
    y1 --> w1["Design writer"] --> g1["3 readers per doc<br/>(up to 3 rounds)"] --> p1["review.md + PR comment"]
  end
  subgraph after["After"]
    direction TB
    b2["Build's design notes"] -->|"brief, background"| x2["design-explainer"]
    x2 --> f2["design doc + change doc<br/>on ob-records"]
  end
```

| | Before | After |
| --- | --- | --- |
| Who writes | The build, inside its design step | A background agent; the build carries on |
| What the build writes first | Rows, a JSON record per call, `design.yaml` | A brief of a few lines |
| Checks | Repo reviewer, agreement reader, cold reader, outside reader | None |
| Owner gets | `review.md` + PR's first comment | Design doc + change doc, linked from Slack, the dashboard and the PR |
| On "why?" | Nothing special | The answer shows the alternative and its cost as a table or picture |

## What changes in /ob:build

- Design step: write a brief and start `ob:design-explainer` in the background, instead of writing the
  design file; call `work_design` with the change doc's URL when the agent returns.
- PR ready: start the explainer again with the diff, and put `Design: <change doc URL>` in the PR
  description.

## Decisions

**1. One skill and one agent, or two skills as before (design, revision)?**
- **One skill with references for each doc, and one agent (recommended).** The method for pictures is
  the same for both docs; one place keeps it from drifting.
- **Two skills.** Mirrors the old split, but repeats the picture rules in both.
- Not costly to undo.

**2. Render Mermaid diagrams to check them before saving?**
- **No (recommended).** It needs a headless Chrome on every machine and is a check the owner chose to
  leave out for now. The skill lists Mermaid's syntax traps instead.
- **Yes, with the old render script.** Catches a diagram that won't draw, at the cost of a browser
  install.
- Not costly to undo.

**3. Every PR gets an explanation, or only builds that designed?**
- **Only builds that designed (recommended).** A one-line fix has its Proof section; a doc would be noise.
- **Every PR.**
- Not costly to undo.

## Effects outside the request

| Where | What you'd notice |
| --- | --- |
| Existing docs on ob-records | Stay where they are; only parts a build touches get the new layout |
| `ob design` commands in ob-cli | Still present and unused by the plugin; untouched by this change |
| Builds without a design | Unchanged |
