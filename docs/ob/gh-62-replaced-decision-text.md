# Context lookups show the text of the decision that replaces a listed one (GH-62)

## Problem

`ob context context`, and the `context_lookup` tool that runs it, mark a decision a newer one replaced with
`[replaced by <id>]`. On 2026-12-13 an agent did not open that id and acted on the outdated rule. The owner wants
the lookup to show the replacing decision's text.

## Change

`replaced()` in `packages/ouroboros-engine/src/graph/lookups.ts` already finds, for each listed id, the decisions
that link to it with SUPERSEDES. It now also returns each one's text. Every place that prints a listed node, the
matches and the nodes reached above and below them, prints under that node's line one indented line per
replacement:

```
- SHIP-1 (GeneralContext) [replaced by SHIP-2] Shipping is free on orders over 50 dollars. Decided by the owner.
  replaced by SHIP-2: Shipping is free on orders over 80 dollars, no longer 50. Decided by the owner.
  <the chain, for a node reached by a walk>
```

## Calls made

- **The whole first line, not cut at 160 characters.** Other entries are cut to keep the list short, but a cut
  can drop exactly the part that changed. A decision's first line is its statement; what follows is who decided
  it and from which session, which the reader can get with `context_get`.
- **The `[replaced by <id>]` marker stays** on the old decision's own line, so it still reads as outdated at a
  glance, and nothing that matches on it breaks.
- **One step only.** A replacement that is itself replaced is listed with its own text and no further note;
  following the chain is out of scope until a case shows it is needed.
- `ob context get` and `search` are unchanged.
