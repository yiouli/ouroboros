# Drawing Mermaid that GitHub draws

Use fenced `mermaid` blocks: GitHub draws them and they diff as text.

## Layout

- A few steps in a row read best left to right (`LR`). Parts grouped by where they run read best top to
  bottom (`TB`); turn a diagram that runs too wide.
- Group boxes in subgraphs that match a real boundary, such as a process, a machine or a cloud account,
  and label each subgraph with what runs there.
- Box text is a name plus at most one short line, with `<br/>` for the break.
- In a sequence diagram, declare the participants first with readable names, and use `actor` for people.
- Before and after: draw both with the same boxes in the same places, so the eye finds what moved.
- Past about ten boxes, split the diagram or move the details to a table.

## Syntax traps

- Quote any label with spaces or punctuation: `a -->|"the job"| b`, `x["Name<br/>(detail)"]`.
- Write `&lt;` and `&gt;` in labels, never a raw `<` or `>`.
- No `;` inside message text: some versions end the statement there.
- `end` is a keyword: never a bare node id or the first word of a message.
- `#` can start an entity code: write "number" or "no." in labels.
- A subgraph's `direction` is ignored when edges cross its border.
