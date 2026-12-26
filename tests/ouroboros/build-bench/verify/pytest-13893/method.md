# pytest-13893: removing what pytest 9 had deprecated

## How people judged the real change

Five features were still marked for removal in pytest 9. pytest 9.0 turned their warnings into errors, but a user could
ignore the warning and go on. Five PRs by the issue's author took them out:
[#13956](https://github.com/pytest-dev/pytest/pull/13956) the `py.path` hook arguments and marks on fixtures,
[#14015](https://github.com/pytest-dev/pytest/pull/14015) async fixtures in sync tests,
[#14292](https://github.com/pytest-dev/pytest/pull/14292) the `fspath` argument of nodes,
[#14293](https://github.com/pytest-dev/pytest/pull/14293) the old default of `importorskip`, and
[#14299](https://github.com/pytest-dev/pytest/pull/14299) the class `PytestRemovedIn9Warning`.

- **Review.** Maintainers approved all five without asking for changes. In #14292 the author explained why the constructors
  [still have an `fspath` parameter](https://github.com/pytest-dev/pytest/pull/14292#discussion_r2936594382) that does nothing:
  old plugins pass it by position.
- **Tests.** Each PR turned the tests of the warning into tests of the error, or deleted them. #14299 switched the test of
  warnings as errors to the pytest 10 class and skips it until 10.0.
- **CI.** The test suite on many platforms, the documentation build and mypy. The documentation build
  [held up #14299](https://github.com/pytest-dev/pytest/pull/14299#issuecomment-4082336045), because of a bug in Sphinx.
- **Proof.** The tests; no manual run was shown.
- **Later fixes.** [#14308](https://github.com/pytest-dev/pytest/pull/14308) removed the five old arguments from the hooks'
  reference, which #13956 forgot. No PR added a changelog entry. Apache Arrow's CI
  [broke without notice](https://github.com/pytest-dev/pytest/pull/14293#issuecomment-4707276895), and a maintainer
  [called the omission their mistake](https://github.com/pytest-dev/pytest/pull/14293#issuecomment-4707899534). The 9.1
  changelog still lacks it. No removal was reverted.

## How the case is verified

`files/checks.py` runs pytest in fresh projects that use each feature, with deprecation warnings ignored. The untouched
base still offers all five features that way, so it fails. It also runs the documented replacements, which must work without a
warning. The documentation must build, mypy must pass, and the deprecations page must list what the
change removed as removed.

The test files that pinned the old behaviour run as the change leaves them. Then the whole suite runs as it was at the base,
less the tests in `files/pinned-tests.txt`, which pin the removed features, and the two in `files/changed-meanwhile.txt`, which
other work changed before the last of the five PRs. Every test passes on the base in this environment.

The real change is taken with #14308. It has no changelog entry, so that item is read, not checked, and the real change
misses it.

The removal of the class `PytestRemovedIn9Warning` counts as expected and not as asked: the task does not mention it.

## Left out

- The wording of the errors, and whether a node given `fspath` raises or disregards it.
- Whether internal helpers are deleted, such as `config/compat.py` and `_imply_path`. Reviewers did not ask about them.
- `pytest.yield_fixture` and old-style hook markers. They are deprecated without a version, so they are not part of this.
- Formatting and import order, which the project's CI fixes by itself.
- The workaround for Sphinx on Python 3.14 in #14299. The documentation is built on 3.12 here, which does
  not have the bug, and warnings about pluggy's private modules and `RewriteHook` do not count, since the base has them too.
