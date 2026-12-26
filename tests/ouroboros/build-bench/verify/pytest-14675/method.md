# pytest-14675: integer truncation limits in TOML

## How people judged the real change

The change is two PRs: [#14751](https://github.com/pytest-dev/pytest/pull/14751) lets `addini` take type expressions, and
[#14692](https://github.com/pytest-dev/pytest/pull/14692) uses that to accept an integer or a string for both options.

- **Review.** The first version registered the options as `int`. A maintainer
  [requested changes](https://github.com/pytest-dev/pytest/pull/14692#pullrequestreview-4665806263): "We can't just change to
  `int`, as that would be a breaking change. We need to allow both". The rest of the review was about how `addini` should
  spell a union, comments and types, and one request to correct the types in the reference page.
- **Tests.** `test_truncation_limits_accept_int_and_string` runs a failing assertion under four configurations: integers and
  strings, each in `[tool.pytest]` and `[tool.pytest.ini_options]`. #14751 tests that a value of neither type is an error.
- **CI.** 34 checks: the test suite on each platform, and the docs build.
- **Proof.** The tests; no manual run was shown.
- **Later fixes.** None to these options as of 2026-12-26.

## How the case is verified

`files/checks.py` runs pytest the way the reporter did, in a fresh project for each configuration, and reads what it prints.
It covers the issue's example, both limits as integers in `pyproject.toml` and `pytest.toml`, and that a limit truly limits.
The maintainer's objection becomes an item of its own: strings in TOML, INI files and `-o` must keep working. The project's
three test files that cover this code must still pass, and its contributor guide asks for a changelog entry and a test.

## Left out

- Union and `Literal` types in `addini`: the maintainers' choice of how to build it. The issue does not mention them.
- The option types shown in the reference page: it already said `int` before the change.
