# agent-edd-loop, _dummy profile notes

TEST FIXTURE and template. A real project copies this file to
`<repo root>/.pixie-swe/agent-edd-loop/NOTES.md` and replaces each section with
what the loop needs for that phase in that project. The tests check that this
file keeps one section per phase of SKILL.md, plus the current inventory and the
falsified diagnoses, so a project that starts from it starts with all of them.

Read this file at the start of every session, then read the live state file at
`$EDDL_STATE_HOME/$EDDL_PROFILE_NAME/state.md`, which is newer than this file and
wins wherever the two disagree.

## Phase L0: prerequisites and the red inventory

The stub stack needs nothing booted.

**Current inventory.** The stub suite has no red cases. A real project lists each
red case here with the run it came from and the date.

## Phase L1: pick the iteration target

The stub has no case groups to pick between.

## Phase L2: triage, harness first

The stub records no traces. A real project names where its traces and persisted
rows are read.

**Falsified diagnoses.** None for the stub. A real project lists each diagnosis
that was falsified, with the evidence that falsified it, so no later session
repeats it.

## Phase L3: plan the iteration across four lanes

The stub has no tooling backlog.

## Phase L4: execute

The stub has nothing to land.

## Phase L5: verify

`stub-evals run --cases <ids> --no-retry` is the targeted run.

## Phase L6: record, report, and continue

The stub prints its summary to stdout.

## Phase L7: the exit gate

`stub-evals suite --all --no-retry` is the full run.
