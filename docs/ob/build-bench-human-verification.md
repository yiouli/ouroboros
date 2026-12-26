# build-bench: judging a change the way its maintainers did

## The problem

build-bench asks a model to read an agent's diff next to a checklist and the real change. Nothing runs, and the
model decides anew on each run which checklist items the issue asked for. In the 2026-12-23 runs plain Claude Code and
/ob:build both resolved 16 of 20 cases, and nobody can say whether a maintainer would have merged those changes.

## What a case is judged by

Each case gets a folder, `tests/ouroboros/build-bench/verify/<case id>/`:

| File | What it holds |
|---|---|
| `method.md` | How people judged the real change: review comments, tests, CI, the author's proof, later fixes and reverts, each with a link. Then how the case is verified because of that, and what is left out and why. |
| `items.json` | The items the change is judged by. |
| `setup.sh` | Installs and builds the project in a checkout. |
| `run.sh` | Runs the checks and prints one line for each: `CHECK <item id> pass` or `CHECK <item id> fail <why>`. |
| `files/` | The tests and scripts `run.sh` uses. |
| `ADAPT.md` | Only when the issue leaves a name or an interface open: what the adapter file must offer to the tests. |

An item is one behaviour or property, with these fields:

- `level`: `asked` when the task text asks for it or it follows from it, `expected` when the task text does not say it
  but the reviewers held the merge for it, or the project's CI, existing tests or contributor rules demand it of any
  change. What only the maintainers could know is not an item; `method.md` names it as left out.
- `core`: true for the items without which the issue is not fixed at all.
- `kind`: `check` when `run.sh` proves it by running code, `review` when it can only be read.
- `source`: links to the comment, test or run it comes from.

The level is fixed in the file, so the grader no longer decides it.

## How a different design can pass

Checks go through what the issue fixes: the command, the HTTP or package interface, the page as a user sees it. Where
the issue leaves a name open, the tests call a small adapter file, and a model writes that file for each change, in the
environment, from `ADAPT.md`. It may only write the adapter: any other edit it makes is undone before the checks run.
The adapter is saved with the grade, so a person can read what it did.

When a check fails, the grading model reads its output and the change. It may mark the failure as the check's fault,
with its reason, for example a test that needs a name the issue never gave. Such an item does not count for the change
or against it. Each of these is listed in the report and read by hand, and a check found wrong is fixed and run again.

## The verdicts

Rules in code decide them, not the model:

- **Resolves**: `yes` when every `asked` item is met, `no` when no `core` item is met, `partly` otherwise.
- **Would be merged as is**: `yes` when every `asked` and every `expected` item is met.
- Coverage: the share of `asked` items met, and the share of `expected` items met.

## How it runs

`verify.mjs` packs each case's folder and the changes to judge, and `hosted/run.mjs` starts one environment for each
case. Inside, `verify-driver.mjs` checks the project out at the base, and for each change resets the checkout, applies
the change, installs, writes the adapter if the case has one, and runs the checks. The untouched base and the real
change (the merge commit of the case's last PR) run the same way as the agents' changes.

A method counts as proven when the real change passes every check and the base fails every `core` check.

## Choices

- **One environment for each case, not for each run.** Seven changes to one project share its install, so 140 runs take
  20 environments, at most 8 at a time.
- **The real change is its merge commit, not its diff on the base.** Diffs of a case's PRs do not apply on the base when
  other work landed between them.
- **The model that grades stays Opus 5.5**, as in the earlier grades, so a changed score comes from the method.
- **A failed install or a run cut short is shown as such**, never as a failed item.
- **Later fixes set the standard.** Where the merged change was itself fixed later, the checks follow the fix and the
  "real change" a method is proven on is the repaired one, so an agent isn't marked down for avoiding the fault.
- **One branch is judged when an agent's branches conflict:** what it left checked out, or else the largest. The agents
  that did this described the branches as alternatives or as work put off, and merging them broke their code.
- **A mode's own planning files are left out** (`own_files` in `modes.json`), so a project's lint doesn't fail a change
  for the notes the mode writes. The checks and the grader read the same change (`lib/change.mjs`).
