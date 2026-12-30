# Formats that tend to work

A menu, not a rule. Start from what the reader must see, and use whatever shows it fastest.

| The reader must see | Often easiest as |
| --- | --- |
| Which parts exist and what talks to what | Boxes and labelled arrows, grouped by where each part runs |
| Who calls whom, in what order | A sequence diagram |
| What states a thing goes through | A state diagram |
| What a user sees or types | A mock of the screen, or the command and what it prints |
| What goes in and what comes out | A few real inputs beside their outputs |
| A data shape | One real sample of it |
| A choice between options | The options side by side, with what each gives and costs |
| A change | The same picture before and after |
| Why a rule or limit exists | The one concrete case that goes wrong without it |
| Something over time | A timeline |

## Small examples

Parts, grouped by where they run:

```mermaid
flowchart LR
  subgraph laptop["Owner's machine"]
    cc["Command center"] -->|"starts"| s["Claude Code session"]
  end
  subgraph slack["Slack"]
    dm["Owner's DM"]
  end
  cc -->|"posts status"| dm
```

Inputs beside outputs:

| Typed in Slack | The session gets |
| --- | --- |
| `fix the login test` | the message as its next prompt |
| `/stop` | an interrupt, and no prompt |

Options side by side:

| | Poll every 5 s | Webhook |
| --- | --- | --- |
| Delay before it shows | Up to 5 s | Under 1 s |
| What it needs | Nothing new | A public URL for the callback |

The case that breaks without a rule:

```text
new build writes  {"state": "waiting"}
old build reads   {"state": "waiting"}   unknown state, so the session shows as crashed
```
