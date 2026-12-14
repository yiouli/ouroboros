# The generated skills

What each skill `/ob:hello` writes holds. Each one is written as a template, `.ouroboros/skills/<name>/SKILL.md`,
and ob renders it to the repo root, `.claude/skills/<name>/SKILL.md`, so every session in the repo loads it;
the unit is in the name. Both are committed.

| Skill | Written by | From the profile slice | Procedure |
| --- | --- | --- | --- |
| `check-<unit>` | the unit's lane | none: the template is the whole skill | Each check that does not run the unit: its whole command, its one-file form, where it runs, how long it takes, what a failure looks like |
| `run-<unit>` | the unit's lane | `units.<unit>.run` | Launch, drive with the committed driver, stop |
| `deploy-<unit>` | the unit's lane | `units.<unit>.deploy.check` | How a merged change ships, and how to read what each environment runs |
| `observe-<unit>` | the unit's lane | `units.<unit>.observe` | How to read each signal, with the filters that help |
| `source-control` | the main session | `source_control.check` | Commit types and header limit, branch form, merge method, format command, hook files, path to package |
| `tickets` | the main session | `tickets.adapter` | How the team references, labels and templates issues; the no-ticket fallback |
| `docs` | the main session | `docs.check` | Where the team's documents live, how to read and share one |

## A skill's template

The profile holds the facts and the template holds the procedure. **A template never copies a profile
value: it names it** as `{{profile:<path>}}`, such as `{{profile:source_control.trunk}}` or
`{{profile:units.api.run.launch}}`, and ob fills it in when it renders. So when a value changes, ob renders
the skills again and nobody edits them. A template is frontmatter (`name` and a `description` with the
verbs an agent would type, such as "run", "start", "screenshot", "test", "deploy") and the procedure:

```markdown
---
name: run-api
description: Launch and drive api … Use when …
---

## Run (agent path)

Run the Launch command above, then the driver, from the worktree root. Pull requests target
{{profile:source_control.trunk}}.

## Gotchas
## Troubleshooting
```

Every skill but `check-<unit>` renders with a generated block over the template's body, which the profile
slice fills and every render rewrites:

```markdown
---
name: run-api
description: Launch and drive api … Use when …
---
<!-- ob:generated from .ouroboros/profile.yaml units.api.run; ob skills sync rewrites this block -->
| Fact | Value |
| --- | --- |
| Launch | `docker compose up -d api` |
| Driver | `bash .claude/skills/run-api/drive.sh` |
<!-- ob:end generated -->

## Run (agent path)
…
```

`check-<unit>` renders as its whole template. **ob renders** on `ob skills sync`, after every `ob profile set`,
and after an agent edits a template or the profile with Claude Code's edit tools. A placeholder that names a
value the profile doesn't set, more than one value, or a personal setting is refused: the skill keeps its old
text, and the refusal names the placeholder.

**Write each skill's template**, never the rendered file: ob refuses an edit of `.claude/skills/<name>/SKILL.md`
whose template exists. **An existing skill is refined, never rewritten**: check its template's claims, fix
what's wrong and add what's missing. A skill set up before templates has none: `ob skills sync` makes one from
the rendered file, without its generated block. Only `SKILL.md` has a template; a driver and its helpers sit in
the rendered skill's folder, `.claude/skills/<name>/`, and are edited there.

**The procedure never restates a fact** the generated block holds: it refers to it ("the Launch command
above"). A profile value the procedure needs elsewhere goes in as a placeholder. It holds what the facts
don't: the order of steps, what each step's output looks like, the gotchas you hit.

## The `run-` skill

Follow Claude Code's run-skill generator: launch the real unit, drive it, commit the driver, and write
only what you ran.

- **The driver is the deliverable.** It sits in the skill's folder (`drive.sh`, with helpers such as
  `shot.mjs` beside it) and exits 0 only when every step passed (`lanes.md`, The driver).
- **Run (agent path) comes first**: the three or four commands that launch, drive and stop it, each with
  what it prints when it works and how long it takes, then what the driver checks and where its
  screenshots or output land.
- **Gotchas are the battle scars**: things that look like they should work and don't, and the workaround,
  each one you actually hit. A generic Gotchas section means you didn't fight hard enough.
- **Troubleshooting** is symptom → fix, only for errors you actually hit.
- **Every code block is a command you ran in this sitting** and that worked. Not from the README, not
  inferred.

A worked example, for a unit run on Pixie's hosted service:

````markdown
## Run (agent path)

The site runs in this worktree's environment on Pixie's hosted service, with the API and its Postgres.
From the worktree root:

```bash
pixie-env up --wait 1800                 # about 12 min cold, seconds when already up
bash .claude/skills/run-web/drive.sh     # ends "run-web: driven; screenshots in ...", exit 0
pixie-env down "$(pixie-env status | awk 'NR==1{print $1}')" --wait 600
```

`drive.sh` checks the API's own 404 JSON, opens `/` and `/login` signed out, then signs in as a test user
it makes once with the stored `AUTH_SERVICE_KEY` and opens `/account`. Each page is saved as a screenshot
in `$TMPDIR/run-web-shots/`. Read them.

## Gotchas

- **The gateway answers 404 too**, with a body starting `pixie gateway:`, when no environment serves the
  address: count a 404 as the API's only with its JSON body.
- **The environment outlives the launch**: take it down yourself, and check `pixie-env ls`.
````

## The `check-` skill

One template per unit, written whole by its lane: frontmatter and body, rendered with no generated block.
The profile holds none of it, but the template still names a profile value it mentions, such as the trunk,
with a placeholder.
It describes every check of the unit that does not run the unit (`lanes.md`, What counts as a check):

- its frontmatter `description` names the checks and the verbs an agent would type, such as "lint",
  "typecheck", "test", "format", "check";
- where the checks run, in one sentence: on this machine, or in the unit's service of the repo's
  environment on Pixie, launched as the `run-` skill launches it;
- a catalog of every check the unit has, as a table with one row a check: what it catches, what it needs
  first (an install, a build, a running environment), where it runs, its whole command, its one-file form,
  and what each cost in this sitting, in time and in resources;
- which checks to pick when: the agent reading the skill picks the ones that suit its change and its
  time, so say which are cheap enough to run after every edit, which a change to one area needs, and which
  the team's CI runs before a merge;
- what a failure looks like, and how to tell a finding in the code from a broken setup;
- the checks that fail on the trunk today, with their findings, so the next agent doesn't chase them;
- one line for each run left out because it starts the unit, such as an end-to-end suite or an eval, saying
  what it is and that it runs where the unit runs.

Every command in it ran in this sitting, each check set up and proven on its own, in the place its cost
gave it (`lanes.md`, Each check's place). A worked example, for a project whose engineer picked Pixie:

````markdown
---
name: check-api
description: Lint, type-check and unit-test the api unit (services/api), for the whole unit or one file. Use when asked to lint, typecheck, test or check api, or before pushing a change to it.
---

## The checks

Pick the checks that suit your change. Each one was set up and proven on its own.

| Check | Catches | Needs first | Runs | Whole unit | One file | Cost |
| --- | --- | --- | --- | --- | --- | --- |
| format | Unformatted code | Nothing | This machine | `gofmt -l .` (1 s) | `gofmt -l <path>` | Light: seconds, one core |
| lint | Style and unused code | The Go modules | Pixie, service `api` | `pixie-env up --wait 1800 && pixie-env exec <env> api -- make lint` (20 s) | `… api -- golangci-lint run <path>` (2 s) | Heavy: downloads modules, about 2 GB of memory |
| test | Broken behaviour in one package | A build | Pixie, service `api` | `… api -- make test` (3 min) | `… api -- go test ./<pkg>/...` (4 s) | Heavy: full build, all cores for 3 min |

`<env>` is the first word of `pixie-env status`'s first line. A command on Pixie starts with the launch,
which takes seconds when the environment is up.

## Which to run

- After each edit: `format`, and the one-file form of `lint` or `test` for what you touched.
- Before a push: all three whole, which is what CI runs.

## What fails on the trunk today

- lint: 12 findings, all `unused variable` in `internal/api/handler.go`.

## Not checks

- `scripts/grade.sh` grades the summary agent's answers and starts the api: it runs where api runs (the
  run-api skill), as part of testing a change on the running unit.
````

## The `deploy-` and `observe-` skills

The route the team uses (the workflow, the platform's command), the harmless read that shows what each
environment runs or what the unit logged, and how to narrow it (a time window, a service, a request id).
Never a command that changes a deployed environment unless the repo documents it as the team's way to
ship.

## The project skills

`source-control`, `tickets` and `docs` are the main session's, written during the homework from the repo's
conventions and the proven checks: each convention with the file or the command output it comes from.
