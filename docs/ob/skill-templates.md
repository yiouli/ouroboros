# Skill templates: skills re-rendered from the profile

## Problem

`/ob:hello` writes the project's skills (`run-`, `check-`, `deploy-`, `observe-<unit>`, `tickets`, `docs`,
`source-control`) into `.claude/skills/<name>/SKILL.md`. `ob skills sync` rewrites only a generated facts
table at the top of most of them. The procedure below it, and the whole `check-<unit>` skill, are written
once and copy profile values into prose. When a value changes, such as `source_control.trunk` going from
`main` to `dev` in PR #49, someone edits those files by hand.

## Decision

Each generated skill gets a template, and the skill Claude Code loads is rendered from it.

- **Where.** The template is `.ouroboros/skills/<name>/SKILL.md`. The rendered skill stays at
  `.claude/skills/<name>/SKILL.md`. Only `SKILL.md` is templated; other files in the skill's folder, such as
  `drive.sh`, stay where they are and are edited directly.
- **Placeholder.** `{{profile:<path>}}` names one profile value, such as `{{profile:source_control.trunk}}`
  or `{{profile:units.ob.run.launch}}`. A string, number or boolean renders as itself; a list renders
  joined with ", ". The syntax can't be mistaken for GitHub Actions' `${{ }}` or a shell variable.
- **Render.** A skill with a profile slice (run, deploy, observe, tickets, docs, source-control) renders as
  the generated header (frontmatter with the template's description, then the facts table between the
  `ob:generated` markers) followed by the template's body with its placeholders filled. Any other template,
  such as `check-<unit>`, renders as the whole template with its placeholders filled.
- **Refusal.** A placeholder that names a path the profile doesn't set, a value that isn't one string,
  number, boolean or list, or a personal setting (one kept in `profile.local.yaml`, which a committed file
  must not carry) refuses that skill: sync prints `refused` with the path, leaves the rendered file as it
  was, and `--check` exits 1.
- **Committed.** Rendered skills stay committed beside their templates, so a checkout without ob and
  Claude Code's own skill loading see them. `ob skills sync --check` reports a rendered skill that
  disagrees with its template as `stale`.

## When ob renders

- `ob profile set` of any path re-renders every skill (before, only the skills whose slice the path named).
- A PostToolUse hook on Claude Code's Edit, Write and MultiEdit re-renders after an agent edits a template or
  `.ouroboros/profile.yaml`, in the checkout that holds the edited file, and tells the agent which skills
  changed. A refusal comes back to the agent as the hook's error.
- `ob skills sync` renders on demand, for a template edited outside Claude Code or after a pull.

## Guarding the rendered file

A PreToolUse hook on Edit, Write and MultiEdit refuses an edit of `.claude/skills/<name>/SKILL.md` when
`.ouroboros/skills/<name>/SKILL.md` exists, and names the template and the placeholder form. Without it, the
next render would silently drop the edit.

## Moving existing setups over

`ob skills sync` makes a template for each generated skill that has none: for each skill the profile's
slices call for, and `check-<unit>` for each unit. The template is the current file without its generated
block, so the first render gives back the same bytes. Hand-written skills ob didn't generate are left alone.
Turning copied values into placeholders is then an edit of the template.

## /ob:hello

Lanes and the main session write each skill's template at `.ouroboros/skills/<name>/SKILL.md`, naming each
profile value they mention with a placeholder, then run `ob skills sync`. The setup's pull request adds
`.ouroboros/skills/` with `.claude/skills/`. Gap mode edits the template the same way.

## Not done

- Re-rendering after a git pull or a shell edit of a template: the committed rendered files and `--check`
  cover those.
- Templating a skill's other files, such as its driver script.
