# Design explanations

When a build makes a design choice, ob explains it to you so you can approve the pull request or
correct a requirement without asking anything. A background agent, `ob:design-explainer`, writes the
explanation, and the build never waits for it.

## When the docs are written

| When | The agent, in the background |
| --- | --- |
| The build designs | Writes the change doc and the proposed design doc |
| The pull request is ready, and whenever a later change alters its design | Updates both docs to what was built |
| The pull request merges | Makes the proposed design doc the part's design doc |

You review them from the Design link in the pull request description, which Slack status and the
dashboard also show.

## Where the docs live

```text
docs/<area>/
  <part>.md                          the part's design doc, as merged
  changes/<YYYY-MM-DD>-<slug>/
    change.md                        what this build changes, and each choice with what it gave up
    <part>.md                        the part's design doc with this build's change in it
  answers/<YYYY-MM-DD>-<slug>.md     an answer too long for a chat reply
```

The part's design doc only ever describes merged code, so a proposal waits next to its change doc
until the merge. These docs live on the `ob-records` branch, where ob keeps a project's docs and
records. A project without that branch commits the docs with the pull request instead.

## How the agent writes

The `z-communication-design` skill asks for the easiest format to understand, such as a diagram, a
real example or a side-by-side table, in place of blocks of text. The skill gives direction and tools,
not a template, and nothing reviews an explanation before you read it.

## A "why" in chat

Every session answers a "why" in the easiest format to follow, and names the alternative with what
it would cost. Chat can't draw Mermaid, so an answer that needs a diagram goes into an answer doc,
and the session replies with its link.

## How it is tested

The `design-explainer` eval gives a model only the docs, or only a "why" reply, and passes them
when it answers the key questions correctly: what was chosen, what was given up and what each
costs. ob's outside reader (`ob prose read`) must also be able to follow the docs.
