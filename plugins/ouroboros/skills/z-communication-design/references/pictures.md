# Which picture shows which point

Pick by what the reader must see. One picture per point; split a picture that tries to show two.

| The reader must see | Show it as |
| --- | --- |
| Which parts exist, where each runs, what talks to what | A flowchart, boxes grouped by the machine or process they run in |
| Who calls whom, in what order | A sequence diagram |
| What states a thing goes through, and what moves it | A state diagram |
| What a user sees or types | A mock of the screen or the command and its output, in a code block |
| What goes in and what comes out | A table of real example inputs and outputs |
| A data shape: a file, a message, a record | One real sample of it, in a code block |
| A choice between options | A table: option, what you get, what it costs, costly to undo or not |
| A change | The same picture before and after, or a Before and After table |
| Why a rule or limit exists | The one concrete case that goes wrong without it |
| A number that matters | The number, with its unit and where it comes from |

## Small examples

Parts, grouped by where they run:

```mermaid
flowchart LR
  subgraph laptop["Owner's machine"]
    cc["Command center"] --> s["Claude Code session"]
  end
  subgraph slack["Slack"]
    dm["Owner's DM"]
  end
  cc -->|"status message"| dm
```

In and out, with real values:

| `search` typed | Printed |
| --- | --- |
| `beanie` | `p3` |
| `snaekers` | `p4` (one letter swapped) |

A choice:

| Option | You get | It costs | Undo |
| --- | --- | --- | --- |
| **Compare at query time (recommended)** | Nothing to build or keep in step | About 1 ms a query at 2,000 products | Not costly |
| Precomputed typo index | Faster past 100,000 products | About 50 entries a word in memory; rebuilt on every product change | Not costly |

The case that breaks without a rule:

```text
old build writes  {"state": "waiting"}      new field
rollback reads    {"state": "waiting"}  ->  unknown state, session shown as crashed
```
