# Ouroboros: V2 scope and sprint plan

V1 (S1 to S14, merged to `main` in #62) delivered `/ob:fix` for code bugs, `/ob:investigate`, `/ob:report`, `/ob:help`, and `/ob:build` for changes and stacked features. It corresponds to milestones M0 to M3 of ob's build order, which [the ob design's appendix D](../../ouroboros/design.md#d-the-plugin-ob-grew-from) records.

V2 adds whole-surface delivery to `/ob:build`, the engine package, the verification gates a surface needs, eval-driven agent work, and simulated users for web products. It corresponds to milestones M4 and M5. `plan.json` beside this file holds V2 as S15 to S25 after V1's sprints, and `inventory.json` holds the requirements each sprint closes. The scope was re-derived from `structure.md` and what V1 learned, not extended from V1's deferral list (see `decisions.md`, 2026-10-19).

## What V2 delivers

When V2 lands, a user with ouroboros installed can:

- run `/ob:build` on a product area too large for one sprint and get intake, a scoped plan to accept, and sprints that land one at a time, each gated by its own command and by a product audit, with the surface gated by coverage's feature-complete and production-ready gates;
- run `/ob:fix` on an LLM agent or a skill that gives the wrong output, and get the misbehavior captured as a red eval case before anything changes;
- run `/ob:build` on a request that builds LLM behavior, and get the eval written red first;
- run `/ob:investigate` to ask whether a test proves its claim, how complete a surface is, how far the build is from its PRD, or what a kind of user would run into;
- have simulated users walk a web product as reviewed personas and charge each miss to the suite before the surface ships.

## Sprints

Sprints run strictly in order, one at a time, each as one PR stacked on the one before.

| Sprint | What lands | Gate |
|---|---|---|
| S15 | `z-product-intake`, `z-development-plan` | ported suites, evals |
| S16 | `z-development-sprint`, the surface flow in `/ob:build` | ported suite, evals, build-surface e2e, a BYOC dry run |
| S17 | The engine package, bundled into the plugin as `bin/ob-engine`, with the `evals` module. `tests/ouroboros/evals.sh` moves onto it | engine tests, bundle check, every V1 eval |
| S18 | Engine `labels` and `review`, `z-verification-evals` | engine tests, evals |
| S19 | Engine `coverage` and the one requirement row model | engine tests |
| S20 | `z-verification-coverage`, `z-verification-e2e-author`, the surface gate | ported suites, evals, build-surface e2e |
| S21 | `z-verification-claim-grade`, investigate's quality questions | ported suite, evals |
| S22 | `z-verification-product-audit` and the `product-auditor` agent as a sprint gate | ported suite, evals, build-surface e2e |
| S23 | `z-development-agent-edd`, the agent path of `/ob:fix`, LLM builds, prompt-opt | ported suites, evals, fix-agent e2e |
| S24 | `z-verification-user-simulation` for web, the `walker` and `frontier-walker` agents | evals, simulate e2e on envd |
| S25 | The `gap-analyst` agent, catalog patches, walks as an intake source, the production-ready gate. Closes V2 | the full surface gate |

The order puts the surface flow's core loop first. Intake, plan and sprint need no engine: the pixie-swe skills they port use none, and V1 itself was built with them. So after S16, `/ob:build` can run a surface such as BYOC for envd, with each sprint's gate command as its proof. The engine comes next, because coverage, claim grading, labels and agent work all sit on it. Coverage comes before claim grading and the product audit, which read its catalog. Simulated users come last, because the gap analyst patches the coverage catalog.

Until S20 and S22 land, `/ob:build`'s surface flow says plainly that the coverage gates and the product audit are not available yet, rather than skipping them silently.

## What counts as proof here

V1's three suites stay, and a report names which one passed:

| Suite | Command | Proves |
|---|---|---|
| Harness | `tests/ouroboros/run-all.sh` and the package tests, now including `@pixie/ouroboros-engine` | Scripts, CLI parsing, schemas, the lint and plugin validation. It says nothing about whether an agent behaves |
| Graded evals | `tests/ouroboros/evals.sh` | A skill's behavior, graded blind over about three samples per case, with teeth. From S17 it runs on the engine's `evals` module |
| End to end | `tests/ouroboros/e2e/run.sh` | A whole command, run headless against a fixture repo, checked against the repo's state and the transcript. V2 adds `build-surface`, `fix-agent` and `simulate` |

Porting a pixie-swe skill also ports its suite, rewired to the fixture profile. An engine module ports its pixie-swe tests into `packages/ouroboros-engine/test/`. A port whose suite is lost is not done.

The `simulate` e2e runs one envd environment on this machine's Docker, as V1's environment e2e does.

## Deferred to V3

Each item is excluded in `inventory.json` with its reason, an owner and an expiry.

| Deferred | Why |
|---|---|
| The engine's `ux` module, `z-product-prototype-capture`, `z-verification-design-audit`, the design-gap path of `/ob:fix`, investigate's fidelity question, and moving product-audit's sweep onto `ux` (M6) | About 32k lines of capture harness and 25k of evals, as large as the rest of V2 combined. It needs Playwright, which the single-file engine bundle cannot carry. pixie-swe's `design-adherence` and `design-gap-loop` stay usable meanwhile |
| Simulated-user drivers for API, CLI, chat agents and Claude Code plugins | structure.md puts them after M6 |
| Retiring pixie-swe | The design audit still lives only in pixie-swe |

## Before S15

1. The user accepted this scope, the sprint order and the V3 deferral. Sprints land on `feat/ouroboros-v2`, which merges into `main` after S16 (`decisions.md`).
2. The engine ships as a bundle inside the plugin. npm is decided in V3 (`decisions.md`).
3. The GitHub issues for S15 to S25 exist: #67 to #77, recorded as each sprint's `ticket`.
4. This directory lands on `main` in a docs PR, so every sprint branches from a base that has it.
