# Design explanations

ob explains each design call a build makes, so the owner understands it well enough to approve the
pull request or correct a requirement. A background agent writes the explanation, and the build never
waits for it.

```mermaid
sequenceDiagram
  participant B as /ob:build
  participant X as design-explainer (background)
  participant R as ob-records
  actor O as Owner
  B->>X: brief, at a design call with a real alternative
  B->>O: change doc link, in Slack status and the dashboard
  Note over B: carries on with its tasks
  X->>R: change.md and the proposed design doc
  B->>X: brief and diff, at PR ready and when the design changes
  X->>R: both docs brought up to what was built
  B->>O: PR with a Design link
  O->>R: reviews both docs together
  B->>X: brief and "merged: yes", once the PR merges
  X->>R: the proposed design doc becomes the part's design doc
```

## The docs

```text
docs/<area>/
  <part>.md                              the part's design doc, as merged
  changes/<YYYY-MM-DD>-<slug>/
    change.md                            what this build changes, and its calls with what each gave up
    <part>.md                            the part's design doc with this build's change in it
  answers/<YYYY-MM-DD>-<slug>.md         an answer too big for a chat reply
```

The part's design doc only ever says what is merged; until then, the proposal sits in the change folder.

A project without an `ob-records` branch keeps the docs in its checkout and commits them with the PR.
The PR's branch is already the proposal there, so the design doc is written at `docs/<area>/<part>.md`
and the change folder holds only `change.md`.

## How the explainer writes

The skill `z-communication-design` gives direction, not rules: use the easiest format to understand,
as much as possible, in place of blocks of text. Three things help the agent pick and draw:

| Tool | What it gives |
| --- | --- |
| `references/formats.md` | What tends to work for what the reader must see, with small examples |
| `references/diagrams.md` | Mermaid's syntax traps, so a diagram draws on GitHub |
| `scripts/preview.mjs <file.md>` | A screenshot of the doc as GitHub draws it, for the agent to look at |

Nothing reviews an explanation before the owner reads it.

## A "why" in chat

Every session gets the practice: answer a "why" in the easiest format to follow, and name the
alternative with its cost. Chat can't draw Mermaid, so an answer that needs a diagram goes to an
answer doc, which the explainer writes in the background.

## How it is tested

The `design-explainer` eval grades an explanation by what a reader takes from it:

```mermaid
sequenceDiagram
  participant E as Explainer or session
  participant R as Reader model
  participant G as Grader model
  E->>R: the docs or reply, nothing else
  R->>G: answers to the key questions
  G->>G: marks them against the key
  G->>G: lists prose a picture would show faster
```

It passes when every answer is right and no such prose is found. A third scenario checks that
`/ob:build` hands off in the background and links the change doc from the PR.
