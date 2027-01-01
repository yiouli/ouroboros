# A background agent explains each build's design choices

When a build makes a design choice, you get two docs to read with its pull request: a change doc
like this one, and the part's design doc with the change in it. A background agent writes both, so the
build never waits for them. The design doc this change proposes is
[Design explanations](design-explanations.md).

## What changes for you

- You review the design doc together with the pull request, and it stays current as the pull
  request changes.
- The part's design doc changes only when the pull request merges. Today the build saves it to
  `ob-records`, the branch where ob keeps a project's docs, before you have reviewed anything.
- When you ask why something is built the way it is, the answer shows it with an example, a table
  or a sketch where it can, and names the alternative with what it would cost.

## The choices this build made

**Until the merge, the proposed design doc waits on `ob-records`, next to the change doc.** You open both from one link, and the code repository stays free of docs. The cost is one
more background run at merge to make it the part's design doc.

**At merge, the background agent rewrites the part's design doc rather than the build copying the
file over.** Another pull request may have changed the same design doc in the meantime, and a plain
copy would erase that change.

**The new `design-explainer` eval passes an explanation only when a model that reads nothing else
answers the key questions about it.** The questions are what was chosen, what was given up, and
what each costs. A second model marks the answers, and ob's outside reader (`ob prose read`) must be
able to follow the docs. Checks on the docs' shape alone can't tell a doc that is hard to read. Each
sample costs a few model calls, and a lenient marking model may let a weak explanation through.

**The agent can screenshot a doc the way GitHub draws it, to check its diagrams, and that needs a
network connection and Chromium.** Without them, the script prints the path of an HTML file
instead.

## What else changes

- An earlier version of this pull request saved `docs/ob/design-explanations.md` to `ob-records`
  before review. I removed it, and it returns when this pull request merges.
- A build that makes no design choice works as it does today.
