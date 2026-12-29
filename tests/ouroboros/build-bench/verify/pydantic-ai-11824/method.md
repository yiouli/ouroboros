# pydantic-ai-11824: a budget ceiling read from the run

`SpendLimits` stops an agent once a `Budget` is spent. The issue asks that `usd` and `tokens` also take a function of the run,
so each customer or agent gets its own allowance.

## How people judged the real change

[#13644](https://github.com/pydantic/pydantic-ai/pull/13644) is the change. [#13665](https://github.com/pydantic/pydantic-ai/pull/13665)
and [#13674](https://github.com/pydantic/pydantic-ai/pull/13674) answered its review and were merged into its branch, so its merge
commit holds all three.

- **Review.** The project's review bot, whose approval a merge needs here, requested changes four times, and the author did what it asked.
  - The resolved ceiling could only be read as `status.budget.usd`, now typed as a number or a function, so code that never
    uses a function would fail its type check ([comment](https://github.com/pydantic/pydantic-ai/pull/13644#discussion_r4591343409)).
  - A function returning 0 raised a `UserError`. A suspended account is normal data and must be refused like any spent budget
    ([comment](https://github.com/pydantic/pydantic-ai/pull/13644#discussion_r4592424160)). The same comment wants NaN and wrong
    types rejected by an error that names the budget.
  - The agent skill that ships with the package did not list the new fields
    ([review](https://github.com/pydantic/pydantic-ai/pull/13665#pullrequestreview-5927944090)).
  - The ceiling's type needed one public name ([comment](https://github.com/pydantic/pydantic-ai/pull/13644#discussion_r4592997677)).
- **Tests.** `TestResolvedCeiling` covers each partition's refusal and status, `warn_at`, tokens, `None`, the counter key, bad values,
  zero, a function that raises, reads outside a run, and specs. It calls the hooks directly.
- **CI.** Tests on five Python versions, full line and branch coverage, strict pyright, ruff, function complexity and docs checks.
- **Proof.** The tests; no run of an application was shown. Before any review the author moved the ceiling's reading to after the
  spend is stored, so that a function that raises cannot lose a billed response.
- **Later fixes.** None to this behaviour as of 2026-12-26. [#18267](https://github.com/pydantic/pydantic-ai/pull/18267) (spend of
  delegated runs) and [#15003](https://github.com/pydantic/pydantic-ai/pull/15003) (a non-numeric `usd` in a spec) touch the same files
  and leave it as it was.

## How the case is verified

`files/checks.py` runs agents with deps against a model whose every request costs $6 and 100 tokens, and reads refusals, statuses,
events and spans as an application does. The issue does not say where a status holds the resolved ceiling, so the check looks for its
value, on the status or on the budget it carries. `files/typing_checks.py` runs pyright under the project's strict settings: on correct
use, on a function that reads a field the deps lack, and on the place where the ceiling was found.

For a function that raises, the check lets it fail at its first call, then its second, and so on, and compares the requests the model
answered with those counted. This holds for any number of calls per request.

The project's spend, docs page and snippet tests run in their versions from before the change. Format, lint, complexity, types and
coverage run on the change with its own tests. Coverage looks only at lines the change added.

## Left out

- The names `usd_limit`, `token_limit` and `Ceiling`, and a public name for the type: the maintainers' choice.
- How often the function is called. The issue says once per request; the merged change calls it more than once and says so in its docs.
- Negative and infinite allowances, and floats: a change may refuse or accept them.
- Whether an event is sent when the function raises: the review left it open.
- `test_postgres.py`, which needs a database server.
