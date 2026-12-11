# Ouroboros: design context

## Surface definition

Ouroboros is the `ob` Claude Code plugin in `plugins/ouroboros/`, together with the code it needs to run: the `ob` command and its profile, work-record and hook logic in `packages/ob-cli/`, five changes to envd in `packages/envd/`, and the plugin's tests in `tests/ouroboros/`. A user reaches it through `/ob:fix`, `/ob:build`, `/ob:investigate`, `/ob:report` and `/ob:help`.

It is not the pixie-swe plugin, which stays installed and in use while ouroboros is built. It is not slack-relay, and it is not envd beyond the changes `structure.md` §8.1 names. The engine package (`packages/ouroboros-engine/`) belongs to the surface and arrives in V2 (see `scope.md`).

## Sources

| Source | Kind | Location | Read | Status |
|---|---|---|---|---|
| Ouroboros structure design | design | `docs/ouroboros/structure.md` | 2026-10-18 | read |
| pixie-swe plugin, every skill, engine, agent, hook and profile fixture | code | `plugins/pixie-swe/` | 2026-10-18 | read |
| envd, env-spec, verify and slack-relay packages and their designs | code, design | `packages/`, `docs/environments/`, `docs/command-center/relay/` | 2026-10-18 | read |
| Profile recommendations from the design conversation | conversation | pasted into the planning session by the user on 2026-10-18; the shared claude.ai link is behind a bot check | 2026-10-18 | read |
| Claude Code plugin, skill, hook, agent and MCP documentation | design | code.claude.com/docs (plugins, skills, hooks, sub-agents, mcp) | 2026-10-18 | read |
| The user's decisions in the planning session | conversation | recorded in `decisions.md` | 2026-10-18 | read |
| V1 as built: the plugin, `packages/ob-cli`, `tests/ouroboros/` and V1's decisions | code, decisions | `plugins/ouroboros/`, `packages/ob-cli/`, `tests/ouroboros/`, `decisions.md` | 2026-10-19 | read |
| The pixie-swe skills and engines V2 ports, measured | code | `plugins/pixie-swe/skills/{surface-intake,surface-plan,sprint-exec,suite-author,coverage-catalog,verify-test-claim,product-audit,agent-edd,agent-edd-loop}`, `plugins/pixie-swe/engines/{eval-kit,labels,review-kit,prompt-opt}` | 2026-10-19 | read |

## Decisions already taken

Each is recorded with its reason in `decisions.md`.

- The shorthand is `ob`. The plugin's name is `ob`, so commands read `/ob:fix`.
- The project profile lives in the project at `.ouroboros/`. The plugin owns the schema, and `ob profile` is the only read path.
- Tests, evals and fixtures live in `tests/ouroboros/`, outside the plugin folder.
- Listing ouroboros's skills, agents and MCP tools in every session is acceptable. Injecting guidance or running hooks that police a session outside an `/ob:` command is not. The owner chose three exceptions, all about how Claude talks or what a compaction keeps: the design guard, the forced Readable output style and the compaction hint (structure.md §2, principle 7).
- The guidelines are placed rule by rule in the skills that act on them, and nothing is injected at session start.
- coverage-catalog's persona, scenario and walk loops belong to verification, in `z-verification-user-simulation`.
- design-adherence's Figma still-frame mode is dropped.
- `customization-audit` moves to `.claude/skills/` in this repo.

## Known deferrals

V1 (S1 to S14) is done. V2 covers M4 and M5. The engine's `ux` module, prototype capture, the design audit and the design-gap path of `/ob:fix` (M6), the non-web simulated-user drivers, and retiring pixie-swe are deferred to V3. The reasons are in `decisions.md` and the list is in `scope.md`.

## Open questions

V2's open questions are listed in `decisions.md` (2026-10-19, "Open questions before S15"): accepting the scope, the engine packaging and the V3 deferral, the branch V2 lands on, and whether `main` gets the surface flow after S16. V1's planning questions are all answered.
