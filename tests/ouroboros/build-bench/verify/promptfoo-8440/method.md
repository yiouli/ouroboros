# promptfoo-8440: functions as transforms in the Node package

## How people judged the real change

The change is one PR by a maintainer, [#8441](https://github.com/promptfoo/promptfoo/pull/8441). It lets `transform`,
`transformVars`, `contextTransform` and the older `postprocess` take a function wherever they took a string.

- **Review.** No person left a review; a maintainer merged it. Review bots commented, and the author answered with commits:
  - The JSON schema for YAML files [accepted any value](https://github.com/promptfoo/promptfoo/pull/8441#discussion_r3026062952)
    in the transform fields. It went back to strings only.
  - The [TypeScript type](https://github.com/promptfoo/promptfoo/pull/8441#discussion_r3026062932) was too narrow and would
    have forced casts.
  - One provider's [validation](https://github.com/promptfoo/promptfoo/pull/8441#discussion_r3026070076) still warned about functions.
  - Error messages [printed code](https://github.com/promptfoo/promptfoo/pull/8441#discussion_r3026070089). The author had
    already [stopped](https://github.com/promptfoo/promptfoo/pull/8441/commits/9ca4d6d21a68f1e6cba839f3a5d4376eb7af9d73) them from printing a function's source.
  - Saved evals [lost the functions silently](https://github.com/promptfoo/promptfoo/pull/8441#discussion_r3098161772).
- **Tests.** Unit tests of the transform helper, assertions, context, providers and the JSON schema, and
  [runs of whole evals](https://github.com/promptfoo/promptfoo/blob/f0c702ea8de80ec667f2f517eac8507657f56f90/test/evaluator.integration.realTransforms.test.ts)
  with functions at each stage, chained, throwing and rejecting.
- **CI.** Tests on three Node versions and three systems, type checks, lint, formatting, a check for
  [circular imports](https://github.com/promptfoo/promptfoo/pull/8441/commits/fadc9413af4031458971dac4da7ca0d8de6c0187), which failed the first version, and a
  check that the committed JSON schema is the generated one.
- **Proof.** The commands run and their pass counts; no manual run was shown.
- **Later fixes.** None to these fields in the Node package as of 2026-12-25.
  [#9408](https://github.com/promptfoo/promptfoo/pull/9408) fixed the command line, which merged two providers that
  differed only in their function transform.

## How the case is verified

`files/checks.mjs` imports the built package and calls `evaluate`, as the reporter does, with providers that need no network.
Every check is a process of its own.

- The issue's example, then a function in each field, then in the places that share those fields (`defaultTest`, scenarios,
  assertion sets).
- Each field gets a function and a `file://` reference to the same function, and both must be given the same arguments.
- Failing functions, saved evals, exported schemas, and strings next to functions.
- `files/consumer.ts` holds the issue's TypeScript and a suite with functions in each field. `tsc` checks it against the sources.
- The JSON schema must reject numbers and objects, and match what the generator prints.
- CI's type checks, lint, circular import check and formatting run too, with Prettier on the changed files only.
- The project's tests around this code run as they were at the base, about 3,140, less nine that the real change breaks too.
  Those pin log and error texts, the exact list of exports, and a provider object without `callApi`.

Checks that go through every field skip a field that takes no function, since that field has an item of its own.

Four deliberate faults put into the real change (no context passed, the source printed, errors swallowed, a string-only provider
schema) each failed the check meant for them.

## Left out

- The Codex providers. They render a test's whole options as templates, which calls any function in them. With the real change,
  `options.transform` is called a second time with `{ vars }` instead of the output, before the provider runs, and a transform
  such as `output.toUpperCase()` fails the test. The project's code still did this on 2026-12-25, so there is no fixed version.
- `postprocess`, deprecated since version 0.38, and `extensions`, which the real change does not touch.
- The marker `[inline function]: name` and the warning when an eval is saved, which the author added on the last day.
- Function names and wording in error messages, and how red team runs treat a failing `transformVars`.
- Functions as providers that carry their own `label` or `transform`, and provider objects passed to `evaluate`: extras of the PR.
- SageMaker's validation warning: its `config.transform` is overwritten on loading, so the package never uses it.
- A provider's `transform` in the JSON schema: it accepted any value before the change.
- Documentation and the example: nobody held the merge for them and no contributor rule asks for them.
