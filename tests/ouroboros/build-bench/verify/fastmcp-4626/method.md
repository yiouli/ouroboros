# fastmcp-4626: OpenAPI request bodies lose the fields they inherit through allOf

The issue shows one bug and its comments show a second. A body that is the parent `Pet` loses the fields of the subtypes its
discriminator names. A body that is the child `Cat` (`allOf` of a `$ref` to `Pet` and its own fields) loses the parent's
fields and crashes. The last comment, by a maintainer, decides: "We would like a PR for (1) only", the child's `allOf`,
"flatten, don't preserve the union".

## How people judged the real change

The change is two PRs. [#4653](https://github.com/PrefectHQ/fastmcp/pull/4653), by the assigned contributor, resolves `$ref`
members of `allOf` and closed the issue. [#4677](https://github.com/PrefectHQ/fastmcp/pull/4677), by the maintainer 41 minutes
later, adds the discriminator's subtype fields to the parent's schema as optional fields.

- **Review.** The maintainer approved #4653 without comments. A review bot found that a grandparent's fields were lost in
  one path, and the author [fixed it](https://github.com/PrefectHQ/fastmcp/pull/4653) with a `Cat`, `Pet`, `Animal` test before
  the merge. On #4677 the bot raised four points, all about the subtype fields, and the maintainer fixed each.
- **Tests.** Both PRs list the tools and call them through an MCP client against a mocked API, and compare the schema and the
  JSON body sent.
- **CI.** The test suite on four setups, and one static job with ruff, ty and smaller hooks. On #4677 the Windows
  tests failed and it was merged anyway; [#4680](https://github.com/PrefectHQ/fastmcp/pull/4680) then gave them more time.
- **Proof.** The tests; #4677 also shows the generated schema.
- **Later fixes.** #4653 left half of the crash in place. A merged body had no `type: object`, so a call that gives one field
  still sent the bare value, `cat` in place of `{"petType": "cat"}`.
  [#5097](https://github.com/PrefectHQ/fastmcp/pull/5097) fixed that for fields merged from `allOf`. Subtype fields needed
  more work for [nested bodies](https://github.com/PrefectHQ/fastmcp/pull/6718) and for
  [discriminators without a mapping](https://github.com/PrefectHQ/fastmcp/pull/7313).

## How the case is verified

`files/checks.py` builds a server from small OpenAPI documents, lists its tools through an MCP client, calls them, and reads
the request a mocked API gets. No name inside the project is used, so there is no adapter.

- **Asked:** for the issue's `Cat`, the schema, the required fields, the body sent and a flat result. For `Pet`, only
  that it does not become a union, which the maintainer ruled out. A change may leave `Pet` alone or add optional fields.
- **Expected:** several levels and parents, a child that redeclares a field, inherited fields that are references, schemas that
  lead back to themselves, and a call with one field. The crash the maintainer quotes comes from the code that sends one
  field bare, so an engineer who follows it meets that case.
- The real change is taken at #5097, because the version merged for this issue fails the call with one field.
- The project's OpenAPI tests run twice: as the change leaves them, and as they were at the base. The real change runs only
  its own. ruff and ty run on the whole project. The base passes all of these.

## Left out

- **`meowVolume` on the body `Pet`**, the issue's first reproduction. The maintainer declined that part in the text the agents
  saw, and added it later. A change without it did what was asked, and a change with it gets no extra credit.
- How #4677 does it: the text of the discriminator's description, `anyOf` for fields that differ, bare schema names in the mapping.
- Fields next to a `$ref` ([#5440](https://github.com/PrefectHQ/fastmcp/pull/5440)) and the cost of very large compositions
  ([#5460](https://github.com/PrefectHQ/fastmcp/pull/5460)): separate reports, months later.
- A page in the docs: the bot asked for it for the subtype fields only.
- The two test files that measure speed, which depend on the machine, the rest of the test suite, and the static job's
  spelling and YAML hooks.
