When the design step revises a design that already exists, the owner gets a review of the revision in the order they check one, posted as the design pull request's first comment and linked from its description. Before, they got a change brief that listed what moved by doc field, and read the whole design to check it.

Part of [#523](https://github.com/yiouli/pixie-swe/issues/523). Builds increment 1 of the [Design revision review](https://github.com/yiouli/pixie-swe/blob/gh-523/design-revision-communication/docs/design-revision-review/implementation.md) design. PR 2 of 3, stacked on #576 (the design, not approved yet); the revision of `/ob:build`'s design for later changes follows, made with this step.

## What changes

### What you'll see

- A revised design's pull request had only its description, a change brief by doc field. It now also has a first comment: the review of the revision, with background, what you'll see, differences from your request, your decisions as questions with the designer's recommendation, the system's parts drawn before and after with what in the request needs each change, effects beyond the request, and your asks checked. The description's pointer paragraph links it and names each decision.
- A new design's pull request is unchanged: no review, since there is nothing to compare with.

### Inside the system

- The design step's hand-over opened the pull request and stopped. On a revision it now runs a new step skill right after the pull request opens, then edits the description's pointer paragraph (`z-development-system-design`'s step 9 and `references/revision.md`).
- There was no step for this review. The new step gathers the request, the design before and after and the check record, maps every change to the part of the system it touches, traces the effects, frames the decisions, writes the sections in a fixed order with fixed headings, and posts the comment (`z-communication-design-revision`, with the accepted GH-451 review as `references/examples.md`).
- The design skill's own design describes the review: a need, a goal, a requirement, a solution sentence and the hand-over step (`docs/system-design-skill/design.yaml`).
- The plugin's design lists the new skill among the communication skills (`docs/ouroboros/design.md`, section 6.6).
- The eval's fake `gh` printed nothing for `gh pr comment`; it prints the comment's link, as `gh` does (`tests/ouroboros/lib/fake-gh.mjs`).

## How to read it

1. `test(...)`: the `revision-review` eval, committed before the skill. Each sample starts at the review step: the revised design is a fixture, and the design pull request is already open as draft #7 with its real description. Read `target.mjs`'s grader, whose checks decide what "done" means.
2. `feat(...)`: the step skill and the design skill's hand-over. The care is in step 9's order: the pull request opens first, so the review can name its number and the description keeps the template `check-pr.mjs` enforces (it caps a description at 8,000 characters, which the GH-451 review passes).
3. `docs(system-design-skill)`: the design skill's own design, revised so it describes the hand-over as built.

## Test plan

All eval runs were on a second machine (magicbox), one session at a time, with opus. Proof rows below link each log.

- **Red**, test commit `a2d42e64` (eval present, step absent), 1 sample per case: gh-451 0/1, gh-380 0/1. No review was posted.
- **Tuning**, this branch's head `fc0bdd6a`, 1 sample per case: gh-451 1/1, gh-380 1/1. No skill change was needed.
- **Gate**, `fc0bdd6a`, 2 samples per case, with teeth. The first run gave gh-451 2/2 and gh-380 1/2: one review was judged to grade its own work, on the line "the fallback never makes things worse than before GH-380". The same review, re-judged four times, passed all four, so the miss was the judge on a borderline line, not the skill. Nothing was changed and the gate was run again: gh-451 2/2, gh-380 2/2, and the teeth copy (step removed) 0/2 on both, as required.
- **The design's acceptance check**: the step, loaded through the Skill tool, wrote a review of this PR's own revision of `docs/system-design-skill/design.yaml`. It is [posted here](https://github.com/yiouli/pixie-swe/pull/577#issuecomment-7033764792) unedited. Two errors in it: it says an edited comment keeps no history you'd notice (GitHub marks edits and keeps them), and it puts the goal's eval in #576 instead of this PR.
- `bash tests/ouroboros/lint-skills.sh` and `bash tests/ouroboros/skills/z-development-system-design/run.sh` pass; `ob design check` passes on the three designs.
- CI does not run on this PR: the Actions budget is used up until 1 December.

