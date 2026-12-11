When the design step revises a design that already exists, the owner now gets a review of the revision. The review's sections follow the order in which the owner checks a revision: what it is about, what they will see, where it differs from their request, their decisions, how the system changes, what else it touches, and whether their asks are met. The design step posts the review as the first comment on the design pull request, and the pull request's description links to it. Before this change, the owner got a change brief in the description. The change brief only listed which fields of the design doc had changed (problem, goals, requirements, solution, implementation), so the owner had to read the whole design to check the revision.

Part of [#523](https://github.com/yiouli/pixie-swe/issues/523). This pull request builds the first increment of the design for this feature, the [Design revision review](https://github.com/yiouli/pixie-swe/blob/gh-523/design-revision-communication/docs/design-revision-review/implementation.md) design. That increment is the review step and the design step's call to it, both described below. This is the second of three stacked pull requests:

1. #576 holds the design doc for this feature, and it is not approved yet.
2. This pull request builds the review step on top of #576.
3. #578, stacked on this one, revises the design of `/ob:build` so that the owner is told about changes found in the middle of a build. #578 was written with this new review step, so it is the first design revision to get a review.

## What changes

### What you'll see

- A revised design's pull request used to have only its description, which held the change brief. It now also has a first comment, which is the review of the revision. The review has these sections, in this order:
  - a background on what the revision is about;
  - what you'll see differently;
  - where the design differs from your request;
  - your decisions, each asked as a question with the designer's recommendation;
  - how the system changes, with the involved parts drawn as diagrams before and after, and for each part the ask in your request that needs its change;
  - the effects beyond your request;
  - your asks, each checked as met or not.

  The description's second paragraph, which links the ticket, the design and the stack, now also links the review and names each decision.
- A new design's pull request is unchanged: no review, since there is nothing to compare with.

### Inside the system

- The design step's last step, the hand-over, used to open the pull request and stop. On a revision, the hand-over now runs a new step skill right after the pull request opens. It then edits the description's second paragraph to link the review. The change is in the design skill's hand-over step (`z-development-system-design`) and in its instructions for revisions (`references/revision.md`).
- Before this pull request, no step wrote this review. The new step (`z-communication-design-revision`) does the following:
  1. It gathers the owner's request, the design before and after, and the design step's record of its checks, which holds the check rounds, the accepted findings and every call the owner answered.
  2. It maps every change to the part of the system it touches.
  3. It traces the effects of each change outside the request.
  4. It frames the decisions the design made by itself as questions for the owner.
  5. It writes the review's sections in a fixed order with fixed headings.
  6. It posts the review as a comment on the pull request.

  The skill's example (`references/examples.md`) is the review the owner already accepted for the GH-451 revision, which added the New session dialog.
- The design skill's own design doc (`docs/system-design-skill/design.yaml`) now describes the review in five places:
  - a need in its problem;
  - a goal;
  - a requirement;
  - a sentence in its solution;
  - its description of the hand-over step.
- The plugin's design (`docs/ouroboros/design.md`) lists the new skill in its section on communication skills.
- The eval's fake `gh` printed nothing for `gh pr comment`; it prints the comment's link, as `gh` does (`tests/ouroboros/lib/fake-gh.mjs`).

## How to read it

1. The `test(...)` commit adds the eval for the review, `revision-review`, before the skill exists. The eval replays two real past design revisions. Each sample starts at the moment the design step has just opened the design pull request. The revised design is a fixture, and the pull request is already open as draft #7 with its real description. The grader in `target.mjs` decides what "done" means. It checks that the review was posted and linked, that its sections are in the owner's checking order, and that "How the system changes" has before-and-after diagrams and a table of parts. It also checks that the review has a table of the asks, never refers to an ask by its number alone, and never asks the owner a question during the run. A judge, which is a separate model call with no tools, grades the rest of the review against facts written for each case.
2. The `feat(...)` commit adds the step skill and the change to the design skill's hand-over. The order inside the hand-over is the part to read with care. The pull request opens first, so the review can name the pull request's number. The review then goes in a comment, not in the description. This keeps the description within the template that `check-pr.mjs` enforces. That template caps a description at 8,000 characters, and the GH-451 review is longer than that.
3. The `docs(system-design-skill)` commit revises the design skill's own design doc so that its hand-over step matches what this pull request builds.

## Test plan

All eval runs were on a separate machine, one session at a time, with opus. This pull request's proof links the log of each run.

The eval has two cases, each a real past design revision. The gh-451 case is the revision that added the New session dialog. The gh-380 case is the revision that caught the design up with a terminal waiting-status fix already shipped. A score such as 1/2 means one sample passed out of two runs of that case.

- At the test commit `a2d42e64`, the eval existed and the new step did not. I ran one sample per case to confirm that the eval fails without the step. Both cases failed, gh-451 0/1 and gh-380 0/1, and no review was posted.
- At this branch's head `fc0bdd6a`, I ran one sample per case without the teeth copy to find anything the skill needed to change. Both cases passed, gh-451 1/1 and gh-380 1/1, so I did not change the skill.
- At `fc0bdd6a`, I ran the gate with two samples per case and with teeth. With teeth, the eval also runs on a copy of the plugin without the new step, and that copy must fail.
  - In the first gate run, gh-451 passed 2/2 and gh-380 passed 1/2.
  - In the failed sample, the judge ruled that the review graded its own work, on the line "the fallback never makes things worse than before GH-380".
  - I had the judge grade that same review four more times, and it passed all four times. So the failure came from the judge on a borderline line, not from the skill.
  - I changed nothing and ran the gate again. Both cases passed, gh-451 2/2 and gh-380 2/2, and the teeth copy failed both cases 0/2, as required.
- The feature's design calls for an acceptance check: the step must write a review of a real revision. I loaded the step through the Skill tool and had it review this pull request's own revision of the design skill's design doc (`docs/system-design-skill/design.yaml`).
  - The review is [posted here](https://github.com/yiouli/pixie-swe/pull/577#issuecomment-7033764792), unedited.
  - It has two errors. First, it says an edited comment keeps no history you would notice, but GitHub marks edits and keeps them. Second, it says the eval for the review is added by #576, the design pull request, but this pull request adds it.
- `bash tests/ouroboros/lint-skills.sh` and `bash tests/ouroboros/skills/z-development-system-design/run.sh` pass; `ob design check` passes on the three designs.
- CI does not run on this PR: the Actions budget is used up until 1 December.