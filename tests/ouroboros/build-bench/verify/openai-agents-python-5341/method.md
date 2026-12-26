# openai-agents-python-5341: a saved run resumes as the wrong agent

A saved run (`RunState`) names its agents. Two agents with one name get keys such as `sub` and `sub#2`, given by sorting on their
configuration. That configuration included the values on each agent's hooks object, so a counter that moved could swap the keys, and
the approved tool call then ran as the other agent.

## How people judged the real change

The change is one PR, [#5362](https://github.com/openai/openai-agents-python/pull/5362). It keeps only the type of the hooks in the sort key.

- **Review.** The project's review bot raised two points on the first version. The author reproduced or confirmed both and fixed them
  before merging. A second maintainer then
  [approved](https://github.com/openai/openai-agents-python/pull/5362), naming both behaviours.
  - Agents that differ only in values on their hooks, such as a display name, became equal. Their keys then followed the order of the
    handoffs, so another order at the restore swapped them ([comment](https://github.com/openai/openai-agents-python/pull/5362#discussion_r4262608839)).
    Saving and restoring such agents now stops with an error.
  - Older saved runs were refused whenever same-name agents had hooks, even when hook state could not have decided the order
    ([comment](https://github.com/openai/openai-agents-python/pull/5362#discussion_r4262608855)). Now only the doubtful ones are refused.
- **Tests.** `tests/test_run_state_hook_identity.py` saves, builds all agents again and resumes, for one-time and lasting approvals,
  streamed or not. It also covers older saves, hook types and the refusals.
- **CI.** Format, lint, mypy, pyright, and the test suite on five Python versions and Windows.
- **Proof.** The tests: the author says which of them fail on the released code and which fail on the first version.
- **Later fixes.** None to this behaviour as of 2026-12-26. [#6184](https://github.com/openai/openai-agents-python/pull/6184) and
  [#6238](https://github.com/openai/openai-agents-python/pull/6238) only skip the comparison for agents with unique names. The
  [0.24.0 release notes](https://github.com/openai/openai-agents-python/releases/tag/v0.24.0) tell users to finish doubtful older runs on the old release.

The repository also has [written rules for saved runs](https://github.com/openai/openai-agents-python/blob/6fc4ab765c1f066bcaef01f2fd7b2c12cd4bcf20/.agents/references/runstate-schema.md):
released saves stay readable, or fail with an explicit error when they cannot be read safely. That matters here, because any new sort key gives old saves new meanings.

## How the case is verified

`files/issue_script.py` is the reporter's script. `files/scenario.py` pauses a run in one process and resumes it in another, with every
agent, hook and tool built anew, and `files/checks.py` reads whose tool ran, who asks for approval and who answered. Each scenario runs
with the two agents' instructions both ways round, because a wrong order is right by luck in one of them. The old saves are written by
the released 0.23.1 itself, installed from PyPI.

Where the right answer is open, a check accepts either the right agent or a `UserError` before any tool runs.
The issue suggests the handoff order as a tie-break for agents that differ only in values on their hooks. The review showed that this
gives the paused call to the other agent when the order changes, so the check changes the order. An existing test already requires
that a reordered graph restores the same agent.

The whole test suite runs as the change leaves it, without the tests marked serial. The RunState tests also run as they were at the base, without the three that pin the
schema version. Two sets of tests cannot run in this environment: one needs `rclone`, the other sends Ctrl-C to a background process.

## Left out

- A new schema version. The rules ask for one when a saved field changes meaning, but allow versions not yet released to be reused, and
  1.19 and 1.20 were not released. What it protects is checked with real saves from 0.23.1.
- Refusing at the save rather than at the restore, doing so before the context is serialized, and the wording of errors.
- Refusing when the application itself removed the difference between its agents after the save.
- Two same-name agents that are equal in all but their hooks' values and are restored in the same order. The merged change refuses them;
  the issue suggests that the order may decide.
- State on other parts of an agent, such as its model or guardrails. The merged change leaves these as they were.
