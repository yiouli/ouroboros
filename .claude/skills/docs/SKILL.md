---
name: docs
description: Read the team's documents. Use when asked to find, read, search or cite a doc, spec, design or page the team keeps.
---
<!-- ob:generated from .ouroboros/profile.yaml docs.check; ob skills sync rewrites this block -->
| Fact | Value |
| --- | --- |
| Call | `Artifact {"action":"list","limit":1}` |
<!-- ob:end generated -->

## Read the docs

The team's documents live in two places.

- **In the repo, under `docs/`**, one folder per topic, such as `docs/hosted-envd-service/` or
  `docs/ob-hello/`. A design folder holds `review.md` (the page a reviewer reads first), `design.yaml`,
  `implementation.md`, `requirements.json`, `decisions/` and `sources/`. Read these with the file tools.
- **On claude.ai artifact pages**, private pages the owner shares for review. Links to them appear in the
  design sources, such as `docs/ob-hello/sources/*.json`. List the newest with the call above, and read
  one with `Artifact {"action":"read","url":"<artifact url>"}`.

**Share** a design or report for review by publishing it as an artifact page and giving the owner its
link. Pages are private until the owner shares them.

## Gotchas

- **The Artifact tool exists only in a session signed in with a claude.ai account.** A session without it
  can still read everything under `docs/`.

## Troubleshooting
