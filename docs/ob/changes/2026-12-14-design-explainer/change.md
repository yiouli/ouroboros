# Design explanations come back, outside the build

Proposed design doc: [Design explanations](design-explanations.md)

Builds explain their design calls again, written by a background agent the build never waits on.

| | Before (ob on main) | After |
| --- | --- | --- |
| Design calls | In the design file the build writes itself | A change doc and the proposed design doc, for you to review with the PR |
| The build | Writes and saves its design file before going on | Hands a brief to the explainer and carries on |
| The part's design doc | Saved on `ob-records` before the PR is reviewed | Changes only when a PR merges |
| You ask "why" | A prose reply | An answer in the easiest format, and a doc when it needs a diagram |

## Calls

**1. Where the proposed design doc waits until the merge**

| | In the change folder on `ob-records` (taken) | On the PR's branch |
| --- | --- | --- |
| You review it | From the same link as the change doc | In the PR's files |
| Projects with `ob-records` | Code repo stays free of docs | Docs land in the code repo |
| Cost | The explainer runs once more at merge | None at merge |

Not costly to undo.

**2. Who makes it the lasting design doc at merge**

The explainer, in the background, not a file copy by the build. Another PR may have merged a change
to the same design doc meanwhile, and a copy would wipe it out. The cost is one more background run
per build. Not costly to undo.

**3. How the eval grades an explanation**

| | A reader model answers key questions (taken) | Checks on shape |
| --- | --- | --- |
| Catches a doc that is hard to follow | Yes | No: PR #81's first version passed them |
| Cost per sample | Two model calls | None |
| Noise | A judge can mark loosely | None |

Not costly to undo.

**4. The preview tool needs a network and Chromium**

It loads the Markdown and Mermaid libraries from a CDN and screenshots with Playwright, which ob's
browser tools already install. Without them it says so and prints the HTML file's path instead. Not
costly to undo.

## Effects outside the request

| Where | What you'd notice |
| --- | --- |
| `docs/ob/design-explanations.md` on ob-records | Removed: PR #81 had saved it before merging. It returns at merge |
| Every session | The "why" practice now gives direction instead of a fixed shape |
| Builds without a design call | Unchanged |
