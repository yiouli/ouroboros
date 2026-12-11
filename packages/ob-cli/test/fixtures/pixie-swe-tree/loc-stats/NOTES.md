# loc-stats: _dummy interpretation notes

This is the neutrality fixture. `dummy-org/dummy-repo` does not exist, so never
run the collectors against it. A real project copies this file to
`<repo root>/.pixie-swe/loc-stats/NOTES.md` and records the traps that change how
that repo's numbers should be read, for example:

- Mirror PRs that re-land the same diff on a second base, and how to find them
  by title so one side can be subtracted.
- Which base each team or person mostly lands on, so a single-base run is not
  read as a per-person comparison.
- Generated trees that should be datagen (and are listed in
  `LOC_EXTRA_DATAGEN_RE`), and hot files that dominate churn by design.
- Reference results from a past window, with the date range, so a rerun can be
  sanity-checked.
