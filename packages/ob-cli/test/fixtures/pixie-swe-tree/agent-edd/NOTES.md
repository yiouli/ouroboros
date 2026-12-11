# agent-edd, _dummy profile notes

TEST FIXTURE and template. A real project copies this file to
`<repo root>/.pixie-swe/agent-edd/NOTES.md` and replaces each section with the
exact commands for that phase and the traps the commands alone will not show.
The tests check that this file keeps one section per phase of SKILL.md, so a
project that starts from it starts with every section.

## Phase 0: prerequisites

The stub stack needs nothing booted. A real project names where its stack runs
and how to reach it.

## Phase 1: reproduce as a draft eval case

The stub has one draft case at `./datasets/drafts/case.json`.

## Phase 2: triage

The stub records no traces. A real project names where its traces are read.

## Phase 3: implementation fix

The stub has no code to fix.

## Phase 4: prompt fix

The stub's override variable is `DUMMY_PROMPT_OVERRIDE_FILE`, and its prompt-opt
profile is the engine's bundled `_dummy`.

## Phase 5: verify green, then out of distribution

The stub gate and suite always pass.

## Phase 6: publish the cases

The stub platform has nothing to sync to.

## Phase 7: promote and ship

The stub has one seam and promoting it is a no-op.
