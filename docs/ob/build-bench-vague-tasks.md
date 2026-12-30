# build-bench: vaguer tasks

## The problem

In 14 of build-bench's 20 cases the issue names the cause or the fix. The bench then mostly tests careful execution, and
hardly tests whether an agent finds the cause, reads a wish well or asks the right question. The owner asked for less
detailed, less scoped tasks like the ones people really write.

## The second set

Ten cases join `cases.json` with `"set": "vague"`. Nine are top picks of the owner's candidate list: cert-manager-7895,
jupytergis-2025, actual-1062, rnote-545, openscreen-1473, argo-cd-31644, lighthouse-9622, otari-4200 and gitea-21633. The
tenth is jj-8017, from the same list. It replaces beekeeper-3334, whose real change colours only binary data and so does
not do what the issue asks. Each request is 9 to 94 words, and every fix merged after October 2026.

- **Selection.** All the rules of the first set hold but one: the issue need not say what "done" means. In its place, a
  careful engineer must be able to answer the request, and the fix's review, tests or later fixes must show where the bar was.
- **Task text.** Only the issue's title and body as they stood when the fix was opened. Comments are left out, because
  here they often hold the implementer's plan.
- **Scored apart.** A command that names no case takes the first 20, as before. `--set vague` takes the ten. The two sets
  are never averaged together.

## Judging

Each case has a method like the first set's (`verify/<case id>/`). The line between the two levels matters more here:

- `asked` holds what any good answer must do, whatever its design. A choice the request leaves open is never asked.
- `expected` holds what reviewers, CI or a later fix insisted on and a careful engineer could have known or asked about.

## A requester who answers

The first set answers every question with "your recommendation", which hides whether the agent asked the right one. A vague
case has `verify/<case id>/answers.md`, the points the project really decided. When the session asks, a small model answers
from that file only what was asked. When the file doesn't settle it, the answer is "your recommendation". Every
question and answer is saved with the run. The first 20 cases are answered as before, so their scores stay comparable.

## Choices

- **Ten cases, not thirty.** They are the ones with a real gap in the request and a result that can be checked by running it.
- **No comparison of the modes yet.** One plain run proves the set works. A full comparison is the owner's call, since
  the last one cost about $1,950 for 20 cases.
