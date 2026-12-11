# _dummy profile notes

Neutrality fixture and profile template. Every value is fake. `ownership.md` and
`reviewers.tsv` here exist so the tests can prove the reviewer-map drift check works
without any real repo present. Never point the skill at this profile for real work.

## Using this as a template

A real profile lives at `<repo root>/.pixie-swe/land-pr-stack/` (see "Setting up a
project profile" in SKILL.md). Copy `profile.env`, `reviewers.tsv` and this file there,
replace every value, and replace this text with the team's own notes:

- **Reviewers.** Which owner reviews which area when a path spans several, how many
  reviewers a request names, and who is never mentioned (the author).
- **Request message.** The team's established format for the parent message, and which
  reactions count as approval.
- **Merging.** The trunk's protection rules and required checks, and whether GitHub
  retargets the next PR on its own after a merge.
- **Flakes.** Which checks fail for infrastructure reasons, and what their log looks like.

The ownership doc itself stays in the repo (`LPS_OWNERSHIP_DOC`). `ownership.md` here
only stands in for it in the tests.
