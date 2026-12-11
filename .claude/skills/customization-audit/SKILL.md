---
name: customization-audit
description: Audit which Claude Code customizations local sessions actually loaded or used, by parsing the transcripts under ~/.claude/projects: context files (CLAUDE.md, AGENTS.md, rules, @-imports), skills, hooks, subagents, MCP servers and guidance reads, including plugin-provided ones (e.g. `pixie-swe:<name>`), plus configured agents and hooks that never fired. Classifies each item's home (tracked root, repo ref, plugin, untracked, gone, builtin) and can ask claude -p what an item was used for (usage mode) or where it should live (placement mode). Use when someone asks which skills or context files get used, what a skill was used for over the last N days, which customizations are not tracked, or where a stray skill should live. Scopes by window, kind, cwd, status and "exclude things already tracked". Machine-specific values come from the project profile at .pixie-swe/customization-audit/ in the repo.
---

# customization-audit (agent runbook)

This skill answers two questions about the Claude Code setup on this machine. The first is what each
customization was actually used for (usage mode). The second is which loaded customizations live
outside the user's tracked roots (the repo or directories they treat as the source of truth for
their customizations) and where they belong (placement mode). Both read the same transcripts,
and both write a raw `-full.md` and a readable `.md`.

The engine is `bin/audit.py` in this skill's directory. Its input is Claude Code's own transcript
store, `~/.claude/projects` (override with `--projects-dir`); it only reads it. Everything
machine-specific, such as the tracked roots, the repos and their refs, worktree path layouts, noise,
local plugin directories, and the placement doctrine, comes from a profile.

## Profile

Find the repo root with `git rev-parse --show-toplevel`. The project profile is
`<repo root>/.pixie-swe/customization-audit/profile.json`, with its doctrine file and an optional
`NOTES.md` beside it. Read the `NOTES.md` before trusting a verdict. Every subcommand resolves the
profile the same way: with no `--profile` it auto-discovers that file from the current directory;
`--profile PATH` takes a `profile.json` or a directory holding one; `--profile none` forces the
built-in default. When there is no project profile the engine says so on stderr and uses the
built-in default (no tracked roots, config home `~/.claude`, no repos). With the default, nothing is
`tracked`, so placement verdicts are weak; say so in one line and offer to set up a profile.
`profiles/_dummy/` in this skill's directory is a test fixture, not a real setup.

**Setting up a project profile.** Copy `profiles/_dummy/profile.json` and
`profiles/_dummy/doctrine.md` from this skill's directory to
`<repo root>/.pixie-swe/customization-audit/` and replace every value. The keys are:

| Key | Meaning |
| --- | --- |
| `name` (required) | Profile name shown in reports. |
| `tracked_roots` (required) | Directories that are the source of truth for customizations. `~/` expands to the home directory. |
| `config_home` (required) | Claude Code's config home, normally `~/.claude`. |
| `tracked_label` | What to call the tracked roots in prompts. |
| `tracked_skill_dirs` | Skill directories inside the tracked roots, for same-name comparison. |
| `tracked_worktree_patterns` | Regexes for worktree checkouts of a tracked root; group 1 is the path inside it. |
| `tracked_skip_dirs` | Extra directory names to skip when indexing tracked roots. |
| `repos` | Project repos: `name`, `path`, `refs` (first match wins), optional `worktree_patterns`. |
| `plugin_dirs` | Local plugin directories loaded with `--plugin-dir`, so `<plugin>:<name>` resolves to them. |
| `builtin_names` | Extra skill or command names to treat as builtin. |
| `noise` | Item `rel` values to drop from scope. |
| `skip_candidate_re` | Regexes on `rel` for items that are never placement candidates. |
| `doctrine_file` | File beside `profile.json` holding the placement doctrine for the judge. |

An unknown key or a missing required key stops the run, so a typo cannot silently change scope.

## Pipeline

Each stage writes a file the next stage reads, so any stage can be rerun alone.

```bash
A=<this skill's directory>/bin/audit.py
W=$SCRATCH/audit          # any scratch dir
python3 $A scan --out $W/events.jsonl [--days 30 | --since 2026-09-01] [--cwd-match REGEX]
python3 $A classify $W/events.jsonl [--profile PATH] --out $W/items.json
python3 $A judge $W/items.json [--profile PATH] --out $W/judged.json --mode placement [scope flags]
python3 $A report $W/judged.json [--profile PATH] --out-prefix $W/NAME --title "..." [scope flags] [--overrides FILE]
```

Ask the user where the two report files should go before writing them outside the scratch dir.

`run` does all four in one call and takes the union of the flags. `--no-llm` skips the judge and still
writes both reports with the classification alone.

A full scan of about 2,000 transcripts (roughly 4 GB) takes a few minutes with `--workers 4`. Keep the
worker count modest, because other sessions share this machine.

## Scope flags

The same scope flags apply to `judge` and `report`. Pass the same set to both so the report's scope
line matches what was judged.

| Flag | Effect |
| --- | --- |
| `--untracked-only` | Drops items whose status is `tracked`, `tracked-mirror`, `builtin`, or `plugin`. This is the "exclude things already tracked" condition. |
| `--kinds skill,hook` | Keeps only these kinds (`context`, `skill`, `read_doc`, `hook`, `agent`, `mcp`). |
| `--include-status` / `--exclude-status` | Comma lists of statuses to keep or drop. |
| `--min-sessions N` | Drops items seen in fewer than N sessions. Configured items that never fired are kept. |

The time window and cwd filter belong to `scan`, because they decide which transcripts are read.

## Modes

Placement mode (the default) sends each item's content, metadata, the profile doctrine, and a diff
against any same-named tracked copy. It returns a recommendation with a rationale, and the readable
report groups items by that recommendation.

Usage mode sends up to 12 real invocations (the args and the user message just before them) and asks
what the item was used for. It only judges skills and agents. The readable report is a
single table sorted by use count.

## Judge reliability

The prompt goes over stdin, since large argv prompts made `claude -p` fail silently with no error.
Each call retries with backoff, and 4 calls run at once. A failed item keeps its `error` field, and
`judge` exits 2 when anything failed unless `--allow-failures` is passed. `judge --resume` with the
same `--out` keeps the good verdicts, attaches them to the fresh classification, and re-asks only the rest. `--max-cost USD` stops a run that is
spending more than expected.

A verdict is a lead, not a fact. Check any verdict that contradicts live state, such as "reconcile"
on something already deleted, against the real source (`git show <ref>:<path>`, `ls`). Then record
the correction in an overrides file:

```json
[{"rel": ".claude/skills/foo", "kind": "skill", "set": {"recommendation": "already-handled"},
  "note": "Checked every tracked ref; all lack it, so the migration is done."}]
```

`report --overrides` applies it and lists the note under "Accuracy notes". An override that matches no item stops the report, so a typo cannot silently drop a correction. Pass `--note "..."` (repeatable) for a finding that is not tied to one item, such as a misjudged class of items or a cost line.

## Statuses

| Status | Meaning |
| --- | --- |
| `tracked` | The realpath is inside a tracked root. |
| `tracked-mirror` | A byte-identical copy exists under a tracked root. For an MCP server, a tracked JSON file with "mcp" in its name lists the server under `mcpServers`, since a redacted backup never matches byte for byte. |
| `tracked-drift` | A tracked root has a same-named copy with different content. |
| `repo:<ref>` | A profile repo tracks it on that ref, and the first matching ref wins. |
| `repo-commit` | Only an old commit in a profile repo has it. |
| `repo-untracked` | It sits in a repo checkout but no ref tracks it. |
| `local-untracked` | It exists on disk and nothing tracks it. |
| `gone` | It no longer exists anywhere the audit can see. |
| `plugin` | It ships inside an installed plugin (under `<config_home>/plugins/`), a synced organization skill (`<config_home>/skills/synced/`), a `plugin_<plugin>_<server>` MCP server, or it was invoked as `<plugin>:<name>` and no known plugin has it. Its marketplace is its home. |
| `configured` | An MCP server from local config. |
| `builtin` | A bundled skill, built-in command, or claude.ai connector. |

## Plugins

Claude Code names a plugin's skills and agents `<plugin>:<name>` in transcripts (a Skill call
`{"skill": "pixie-swe:create-pr"}`, a slash command `/pixie-swe:create-pr`, an Agent call with
`subagent_type` `pixie-swe:<agent>`), and the skill's base directory text points into the plugin.
The audit resolves the plugin from `<config_home>/plugins/installed_plugins.json`, from the profile's
`plugin_dirs`, and from any base directory that sits inside a directory holding
`.claude-plugin/plugin.json`. A resolved item is keyed by its real path, so a plugin you develop
inside a tracked root classifies as `tracked` (with a `plugin` field naming it) while a marketplace
copy classifies as `plugin`. Hook commands written with `${CLAUDE_PLUGIN_ROOT}` resolve to the one
known plugin holding that file, and plugin agents and hooks that never fired come from inventory.

## Tests

Run `tests/run.sh`. It builds a fake home with a git repo, an installed plugin, a local plugin and
synthetic fixture transcripts, runs everything against the `_dummy` profile with a stubbed LLM, and
includes teeth for unknown and malformed profiles, invalid judge output, a vacuous `--untracked-only`
pass, a namespaced skill folded into a same-named local one, a hook keyed by its interpreter, load
markers echoed inside tool output, and the default profile tracking anything.
