# The change doc

`docs/<area>/changes/<YYYY-MM-DD>-<slug>.md` is one build's change, for the owner deciding on it. The
build writes it when it designs and brings it up to what was built when its pull request is ready.
Rewrite it in place each time, and keep each decision's number and wording once the owner has seen it.

Start with the title, saying the change in plain words, and a line linking the design doc:
`Design doc: [<part>](../<part>.md)`. Then these sections, each kept short, and any of them left out
when it would be empty:

| Section | Shows |
| --- | --- |
| `## Before and after` | The same picture of the involved parts, before and after; or a `\| \| Before \| After \|` table. Then a table of each changed part: before, after, and what in the request needs it. A change nothing in the request needs is marked so |
| `## What you'll see` | What the user sees or runs, before and after, with example values marked as examples |
| `## Different from your request` | Each place it differs from what the owner asked: what was asked, what it does, why |
| `## Decisions` | Each real choice the owner may want to make, in the form below |
| `## Effects outside the request` | A `\| Where \| What you'd notice \|` table: existing installs and data, rollback, limits, nearby features, and a last row for what stays unchanged |

Each decision:

```markdown
**1. <the question, in one sentence>**
- **<the option taken> (recommended).** <what it gives, and why it was taken>
- **<the alternative>.** <what it is good for, and why it was set aside>
- Not costly to undo.
```

The last line is "Not costly to undo." or "Costly to undo, since" and what undoing takes. A choice that
is cheap to change and invisible to the owner is not a decision here; it goes in the design doc's "why".
