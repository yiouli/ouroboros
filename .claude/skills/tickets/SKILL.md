---
name: tickets
description: Read and update this project's tickets through its ticket adapter. Use when asked to open, read, update, move, block or link a ticket or issue.
---
<!-- ob:generated from .ouroboros/profile.yaml tickets.adapter; ob skills sync rewrites this block -->
| Fact | Value |
| --- | --- |
| Adapter | `builtin:github` |
<!-- ob:end generated -->

## Use the tickets

Tickets are the GitHub issues of `yiouli/ouroboros`. A ticket is named `GH-<n>` in commits, branches and
pull request titles, and `#<n>` on GitHub, where a pull request that fixes one says `Closes #<n>` in its
body. ob's adapter takes either form.

```bash
gh issue list -L 8 --json number,title,labels
gh label list -L 40
```

**Labels.** The repo has `ob: <stage>` labels (`ob: planning` through `ob: done`, and `ob: blocked`) beside
GitHub's defaults (`bug`, `enhancement`, `good first issue` and the rest). Read a ticket's labels with the
commands above.

**Templates.** The repo has no issue templates (`.github/ISSUE_TEMPLATE/` is absent). An issue title
states the problem or the outcome as a sentence, such as "Supervisor can't find ob on any user's machine,
so build-record messages never arrive".

**No ticket.** Small fixes and docs merge without one: about half the commits on `main` name no ticket.
Open an issue first for anything ob builds or fixes end to end, since its stage labels live there.

## Gotchas

## Troubleshooting
