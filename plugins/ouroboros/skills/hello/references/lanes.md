# The lane guide

A lane sets up one unit of the project while the main session of `/ob:hello` writes the project's own
skills. For each activity the engineer picked, the lane finds the unit's facts, proves them with
`ob access prove`, and writes the activity's skill as a template, `.ouroboros/skills/<name>/SKILL.md`: its
procedure, naming each profile value as `{{profile:<path>}}`, and, for Run, the driver that drives the
running unit. The main session records the facts in the profile and renders each skill, with its header
generated from them. The check skill is the exception: the lane writes its template whole, with its commands
inside, and the profile holds nothing of it. A lane never asks the engineer and never writes the profile. An item that needs a choice only the
engineer can make, or a step only they can do, is **parked**: the lane records what is needed and why, and
carries on with everything that doesn't depend on it. **Park only what you cannot work out**: when the
repo, this machine or a run of your own can settle a thing, settle it, and say what you chose in the skill. The lane works in two phases (The phases, below):
it plans, returning what its unit needs from the shared environment as data, then, once the main session
has built that environment, it runs and proves. It returns at the end as a `LaneReturn`, and the main
session turns its parked items into round two's questions.

`ob` is `"${CLAUDE_PLUGIN_ROOT}/bin/ob"`. Every `ob` command a lane runs has `OB_PROFILE_ROOT=<main checkout>`
in front of it, so the prover reads the main checkout's profile and keeps its results there, while the
commands it proves run in the worktree. Read the project's settings with
`OB_PROFILE_ROOT=<main checkout> ob profile context hello` and the units with `ob part list --json`, never
from the profile file. `skills.md` (beside this guide) says what each skill file holds.

## The brief

```ts
type Activity = "checks" | "run" | "deploy" | "observe";
interface LaneBrief {
  lane: string;                         // the unit's name
  unit: { paths: string[] };            // the main session's reading of the unit
  worktree: string;                     // the sitting's one worktree, shared by every lane
  run: string;                          // the sitting's run folder, where the lane writes <lane>.json
  main: string;                         // the main checkout, set as OB_PROFILE_ROOT on every ob command
  activities: Activity[];               // the engineer's picks, in their fixed order
  place?: { runs: "local" | "pixie"; typed?: string; units?: string[] };   // where the heavy work happens (places.md): this
                                        // machine or Pixie, for the unit's build, running copy and checks, and every unit there
  skills: string[];                     // this unit's skills already in the main checkout's .claude/skills/
  answers?: { id: string; picked: string; typed?: string }[];   // on a resume
}
```

At the start, and each time an activity starts, write `{"lane": "<lane>", "activity": "<activity>", "running": true}`
to `<run folder>/<lane>.json`. Run every command in the worktree, never in the main checkout. Other lanes
work in the same worktree at the same time: write only your unit's own files, and only those of the
activities in your brief. **A shared file has one writer, the main session**: an environment spec, a
container build (`Dockerfile`), a root config or lockfile. Never edit one, and never run `pixie-env up`
or `pixie-env down`: return what your unit needs in them as `envChanges`. A file of an activity left out
of the brief, such as `run-<unit>`'s skill when only Checks is picked, is never edited either, even when
your work makes a line of it stale: name that line in `open`. Never search outside the worktree and the
main checkout, such as `find /` or `find ~`, except the credential search below.

## The phases

1. **Plan**, in parallel with the other lanes, running nothing heavy, and nothing in an environment but
   the program check below: read the unit, pick each check's and the launch's commands for the place in
   your brief, and write down what your unit needs from the shared files: its service in the environment
   spec, the packages and tools its image needs, the paths its build reads. Return a `LanePlan` (The
   return).

   **Before you return it, check the image has every program the checks need.** List each program the
   check commands run, and each program the unit's code and tests start: search its sources, tests and
   scripts for `spawn`, `execFile`, `exec`, `execSync`, `execa` and `which` calls and the commands its
   shell scripts run (such as `unzip`, `zip`, `python3`, `openssl`, `ssh-keygen`, `git`). Add what the
   checks need installed to match CI, such as a whole-workspace install when CI installs the whole
   workspace. Then check each program against the unit's image: when the environment is already up
   (`pixie-env status`), run
   `pixie-env exec <env> <service> -- sh -c 'for p in <programs>; do command -v "$p" >/dev/null || echo "missing $p"; done'`;
   otherwise read the unit's container build and its base image. Every program missing goes in
   `envChanges`, also one whose tests skip themselves without it, such as a linter a test calls only when
   it is installed: the check is meant to run those tests. Never leave a missing program in `open` for
   later. *Why:* the first build then holds everything the checks run, and no check comes back
   for a second build.
2. **Build**: the environment's first build started at the start of the sitting, from the spec as it was,
   so it may already be up while you plan. The main session applies every lane's `envChanges` in one edit
   and brings the environment up once more, as Run launches it, which rebuilds only what the changes touch. It sends `{"environment": {"name": "<env>", "state": "ready"}}`, or the
   failed launch's output as `state`.
3. **Run**, in parallel with the other lanes: prove each activity in that environment and on this
   machine (each check with its short form, its whole suite left running in the background), write your
   skills and driver, and return your `LaneReturn`. A check's command that starts with
   Run's launch finds the environment already up from the current spec, so its launch changes nothing. An environment that failed to
   come up is `open` for every activity that needs it, with its output. **The environment is built once,
   from the plans: never come back for another build.** A check that fails for a program missing in the
   image (`command not found`, a missing shared library) is `open`, naming the program to add; anything
   else a check finds, such as a failing test, a stale bundle or an install that differs from CI's, is a
   finding, and its fix goes in `open`.

A repo of one or two units has no lanes: the main session follows the same phases itself, unit by unit.

## The order

An activity starts only when the one before it is working, parked or not picked: Checks, Run, Deploy,
Observe, for the activities the brief names. An activity the brief leaves out is `not picked`, and one
that doesn't apply to the unit (`survey.md`) is `not needed`. A parked activity holds back only the
activities that need it: a broken build holds back Run, and the lane goes on with Deploy and Observe.

## Each activity

| Activity | The lane finds and proves | Proof | Skill it writes |
| --- | --- | --- | --- |
| Checks | `run.prerequisites`, `run.setup` (the dependency install) and `run.build` (what the checks need built where they run, such as the workspace packages a type check reads); then every check of the unit (What counts as a check, below), each set up on its own (Each check on its own, below), with its whole command for the unit in the check's own place (Each check's place, below), what it costs there in time and resources, and its one-file form, the quick per-file or per-package command with `<pkg>`, `<path>` or `<files>`. The check commands go in the skill, never in the profile | `ob access prove build --part <unit> --try …`; then each check's one-file form, run on one real file or package of the unit (seconds); then every whole check started in the background, its result read before the return (Proving a check, below) | `check-<unit>`, written whole |
| Run | `run.launch` for the brief's place (below), `run.ready.url` or `run.ready.check`, `run.config` (each setting and credential the running unit reads, described, never its value), and `run.driver.surface`, `.command`, `.sign_in` and `.seed` | `ob access prove environment --part <unit> --try …`, then the driver run by hand to exit 0 | `run-<unit>` with its driver |
| Deploy | How the unit ships (its deploy workflow, platform or release job, from `systems.md`'s deploy rows) and a harmless call that reads what each environment runs: `deploy.check.call` and `.expect` | `ob access prove deploy --part <unit> --try …` | `deploy-<unit>` |
| Observe | One check for each signal the running unit has where it runs (logs, traces, metrics, flags), from `systems.md`: `observe.<kind>.check.call` and `.expect` | `ob access prove <kind> --part <unit> --try …` | `observe-<unit>` |

Give each profile setting to `--try` as `units.<unit>.<path>=<value>`. Every proof runs detached:
`OB_ACCESS_DETACH=1 ob access prove …` prints the proof's pid and returns at once; then run
`ob access wait <name> --part <unit>` in a foreground Bash call with a 600-second timeout, again while it
exits 124. Exit 0 is proven and 1 failed; read the result with `ob access list --part <unit> --json`.

**What counts as a check.** A check is anything the repo runs to find a problem in the unit without
starting the unit: lint, a format check, a type check, unit tests, a build, a bundle or schema check,
whatever its script is called. Find them from what CI runs for the unit's paths, the manifest's scripts,
the task runner's targets, a pre-commit config and the contributing notes (`survey.md`, The project's own
checks). A run that starts the unit or needs it running, such as an end-to-end suite, a browser test, a
load test or an eval of an agent, is not a check: it belongs with running the unit, where a build tests
the change the way a user would. Leave it out of the checks, and name it in the skill in one line, with
what it is and that it runs where the unit runs, so nobody adds it later as a check.

**Each check on its own.** The skill is a catalog: an agent at work reads it and picks the checks that
suit what it changed and how much time it has, so each entry must stand without the others. Set up and
prove each check separately: its own command, its own place, its own cost, its own evidence. A check that
can't be set up is that check's `blocker` and holds back no other check.

**Each check's place, from its cost.** The engineer's `heavy-work` pick says where heavy work goes, so
place each check by what it costs:

- With `runs: "local"`, every check runs on this machine.
- With `runs: "pixie"`, a heavy check runs in the unit's service on Pixie, and a light check runs on this
  machine. Heavy is about the resources a check uses, never how long it takes: a check is heavy when it
  needs a dependency install or a build first, such as a type check that reads built packages, or when
  its run takes most of this machine's CPU, memory or disk. A light check needs nothing built and uses
  little of them, such as a lint or a format check on the source, however long it runs: a slow check
  that uses little would take as long on Pixie. A light check whose program this
  machine lacks runs on Pixie too: never install a program here to keep a check local.

Decide before the first run from what the check needs, and correct it from what you see: a check
placed here whose whole run then loads the machine heavily moves to Pixie, and is proven there. A check's
one-file form runs where its whole form runs. What a check needs built is built in that check's place.
Never narrow a check to fit a place: a heavy check that Pixie can't run is parked as a `place` item, with
what stops it, and never run here in its stead.

**Proving a check: its one-file form, then the whole check in the background.** Prove each check by
running its one-file form on one real file or package of the unit, in the check's place: it takes seconds
and shows the command, the tools and the place work. Then start every whole check once, each in one
background Bash call that writes its output and its exit code to a log in the run folder:

```bash
mkdir -p "<run folder>/<lane>-checks"
( <the check's whole command>; echo "exit $?" ) > "<run folder>/<lane>-checks/<name>.log" 2>&1
```

On this machine, the whole command goes through `ob queue run --label "<lane> <name>" -- <command>`, so
one heavy run happens at a time. Put a regular expression for each such command in your return's `heavy`: it
matches the whole command and not its one-file form, so the queue hook refuses the whole command run
without the queue and lets one file's run through. Go on with the next activity while they run. Before you return, read each
log: wait for its last line, `exit <code>`, for up to 30 minutes, then take the result from the log. Never
run a whole check a second time to read its failures. A check still running after that is a finding that
says so, with the log's path. Note each whole check's cost as you saw it: how long it took, and what it
needed first (an install, a build, a running environment). Each check's evidence in the skill is what you saw, such as "`vitest run
src/a.test.ts` in the environment: 12 passed in 4 s; the whole suite: 412 passed in 3 min".

**A check is set up when its one-file form runs to the end and its result is read**: failing code is a
finding, not a setup failure. **Red results are findings**: record the check as it fails, with its failures. Never edit
code, tests, a container build or the environment to make a check pass, nor run it another way to dodge a
failure, such as pinning another runtime version, switching the user, or running it on a copy of the
repo. Write such a check into the skill as it is, name its failures there under what fails on the trunk
today, and return it in `findings` with a one-line summary, such as "12 lint findings". When the output is a missing program, a missing build or a configuration error, the check is
not set up: install the program or fix the setup. Never prove another command in place of the one the repo
runs because its program is missing; a program you can't install is the check's `blocker`.

**A recorded setting the repo contradicts.** Before an activity proves, read its settings. A confirmed
setting whose sources give another value, such as a test command CI runs differently, is parked as
`contradicted`, with both values and their evidence as its options; prove neither until the answer comes.

**A setting the repo leaves open.** When the repo documents two candidates for one setting and only the
engineer knows which the team uses, such as two deploy routes, park a `choice` with each candidate and its
evidence. Prove what doesn't depend on it.

A system detected with no row in `systems.md` is an `open` entry whose reason names it as detected with no
supported tool, unless the repo documents its own command for it, which is supported whatever it reaches.

## Run

Run follows Claude Code's run-skill generator: **launch the real unit, drive it, commit the driver, and
put in the skill only commands you ran in this sitting.** A skill that paraphrases the README is not done.

### The launch, by place

The brief's `place` says where the unit runs. It runs there or the question comes back: when it can't, the
lane parks a `place` item saying what stops it and what would unblock it, and never runs the unit another
way on its own, such as on this machine when the engineer picked Pixie. That holds for every kind
of unit: a plugin or a command-line tool on Pixie's service runs in a container there too, such as a
Claude Code session in the environment with the plugin loaded.

- **`runs: "local"`, and the repo launches the unit its own way** (`survey.md`, The project's own
  launch): the project's own command, as the repo gives it (`docker compose up api`, `make dev`). Its
  ready check is what that command serves.
- **`runs: "local"`, and the repo has no launch of its own for the unit**: local Docker, on the unit's own
  spec at `<the unit's folder>/compose.env.yaml`,
  whose `x-env.project` is `<project>-<unit>`, and its envd entry, written with
  `ob envd project <project>-<unit> --repo <main checkout> --spec <the spec in the worktree> --runtime local-compose`.
  On exit 3 from `ob envd project`, no user service to restart, Run is `open`
  with `pixie-env install-service` as its fix.
- **`runs: "pixie"`**: the repo's one spec, `compose.env.yaml` at the worktree's
  root, which every unit in `place.units` shares; no envd entry is written. Your services' entries
  (`expose`, `build`, `secrets`, `ready`), and the `x-env` block (`version: 1`, `project: <project>`)
  when the file doesn't exist yet, go in your plan's `envChanges`; the main session writes the file, as
  the first lane would once have with `set -C; cat > compose.env.yaml <<'EOF' … EOF`.
  The launch is `pixie-env up --wait 1800`, which brings up or updates the worktree's one environment for
  every unit, and the ready check reads the unit's own route from `pixie-env status`.
- **`typed`**: the engineer's own words for the place. Follow them as typed.

A spec builds each service from the repo, with a container build of its own where the unit has none (put
it beside the unit, such as `<unit folder>/env/Dockerfile`), and names each file it rests on in `files`.
Both are shared files: a lane returns its entries and its container build's content as `envChanges`, and
the main session writes them. The main
session checks the spec with `pixie-env lint <spec>` until it passes, before the one up. Mark a scenario as
a gate only when the engineer approves it: envd pins its hash, and an edited gate counts only after it is
approved again.

A container build installs the dependencies before it copies the source, so a change to the source alone
reuses the cached install. It copies the lockfile and every manifest the install reads (with pnpm, the root
`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, each workspace package's `package.json` and any
`.npmrc`), runs the install, then copies the rest and builds. Slow steps that don't read the source, such
as system packages and browser installs, go before the source copy. A program you add keeps that order, and
an edit to a container build that already installs this way keeps it.

### Credentials

A unit that needs a credential to run for real, such as a sign-in provider's key, a payment sandbox key, a
test account or a Claude Code token, gets the engineer's real one. Never point the unit at a placeholder
(`*.invalid`, a dummy key) to make it start: a run skill that can't reach the signed-in pages is not done.
A Claude Code session always signs in with `CLAUDE_CODE_OAUTH_TOKEN`, a token from `claude setup-token`,
never `ANTHROPIC_API_KEY`; that holds for every service that runs Claude Code.

1. **Look for one the engineer already has**, by the variable's name and the service's name, never
   printing a value:
   - `pixie-env secret list` on Pixie's service: a secret already stored for the project is used as it is;
   - the main checkout's untracked env files (`git -C <main checkout> status --ignored --short` names
     them), read with `grep -l '^<NAME>='`;
   - folders in the engineer's home whose names say they hold test or end-to-end credentials, at most three
     levels deep: `find ~ -maxdepth 3 \( -name '*.env' -o -name '.env*' \) -path '*e2e*' 2>/dev/null | head -50`,
     then `grep -l '^<NAME>=' <those files>`.
2. **Park what isn't stored yet** as a `credential` item: with a file found, its options are "Use the one
   in `<file>`" (recommended), whose `store` is the line that pipes it into the store without showing it,
   such as `( set -a; . ~/.acme-e2e/stripe.env; printf %s "$STRIPE_SECRET_KEY" ) | pixie-env secret set STRIPE_KEY`,
   then "I'll set my own" and Skip; with none found, its `step` is the command that stores it, run in the
   engineer's own terminal, such as `pixie-env secret set STRIPE_KEY`, which asks for the value without
   showing it, with Done and Skip. When the installed `pixie-env` is older than the plugin's (machine
   facts `envd.current` false, or `pixie-env secret set` doesn't ask), the step names the plugin's own
   copy: `node <plugin root>/bin/pixie-env secret set STRIPE_KEY`. A Claude Code token's step starts with `claude setup-token`.
3. Meanwhile, write the spec and the driver so the unit reads the credential where the store puts it (a
   spec secret with `as_env: true`), and go on with what doesn't need it.

**Never switch an integration off to make a unit start.** A unit whose integration (a chat app, a payment
provider, a sign-in provider) lacks its credential keeps the integration on: the spec still names the
secret, the driver checks the integration connects, and the credential is parked as above. No option in a
parked item, and no line of the skill, describes the unit with the integration off as its default, such as
"It has no Slack connection"; running without it is only the credential's Skip, whose `leadsTo` says what
goes untried.

Never print, log, write or commit a credential's value. **`pixie-env exec` redacts anything that looks
like a token in what it prints**, which also breaks JSON that holds one: a driver that reads a stored
credential, or checks output that may hold one, does so inside the container
(`pixie-env exec <env> <service> -- node -e '…'`) and prints only the verdict.

### The driver

The driver is the deliverable: a script in the skill's folder, such as
`.claude/skills/run-<unit>/drive.sh`, that drives the running unit through its surface and exits 0 only
when every step passed.

| Surface | The driver |
| --- | --- |
| `server` | `curl` (or a small client) against the unit's routes, checking real answers, not just status codes |
| `gui` | Playwright's headless Chromium: open the main pages, save a screenshot of each, and read the screenshots |
| `cli` | The command run with representative arguments, checking exit codes and output |
| `agent` | A real headless session (`claude -p`, signed in with `CLAUDE_CODE_OAUTH_TOKEN`), checking from its `stream-json` output that the plugin or agent loaded and acted |
| `library` | A script that imports the unit and calls it |

- **Signed in where the unit has a sign-in.** Drive the signed-out pages and the signed-in ones: make a
  test user through the provider's admin API with the stored credential, inside the environment, and sign
  it in with a password; never drive a third-party sign-in page such as Google's.
- **In the outside apps where its users see or act on what it does** (Outside apps, below), as the test
  user, never as the engineer.
- **No machine's own paths.** The driver finds the repo root with `git rev-parse --show-toplevel` and the
  environment with `pixie-env status`; it writes screenshots and output under `${TMPDIR:-/tmp}`.
- Run it until it exits 0 against the real unit, then once more from a fresh shell, following the skill's
  Run section line by line. Every obstacle you hit is a Gotcha or a Troubleshooting entry.
- **Take the environment down** is the main session's step at the close, not yours: name every
  environment you used in `environments`, so the close
  can check it is gone.

### Outside apps

Some of what a unit's users see and do happens in another company's web app: a chat app's messages and
buttons, a ticket the unit files, a pull request it opens. A check of the unit there needs a person signed
in to that app, and no API clicks a button or types as a user. The test browser is that person: a browser
signed in as a test user of the engineer's, never as the engineer.

1. **List the outside apps** from the unit's integrations: a chat app's tokens or a tracker's key in
   `run.config`, a webhook it posts to, a bot it runs as. For each, the driver needs a test account there
   and a place in it the unit acts on, such as a test channel or a scratch repository.
2. **Park what only the engineer can make** as a `blocker` item each: the test account ("a separate account
   in your workspace, never your own"), and a scratch place the unit may write to when it writes outside.
3. **Park the sign-in** as a `blocker` whose `step` is `! ob browser-login --profile test <app's sign-in
   url>`: a window opens, the engineer signs the test account in, then closes it, and ob saves the sign-in
   for every later session on this machine. A value the unit needs about the test account that the signed-in
   app shows, such as Slack's member id, is read from the saved sign-in (`ob browser-state --profile test`
   names the file) and stored beside the unit's other secrets, never asked of the engineer.
4. **After Done**, prove it: `ob browser-check --profile test <a signed-in page of the app>` prints the
   page's final URL and title, and a signed-out browser lands on the sign-in page instead. Record it as
   `units.<unit>.run.browser.check.call` and `.expect` (a pattern only the signed-in page's URL or title
   matches), and who the test user is as `run.browser.as`, such as "Slack test user ob-test in the owner's
   workspace". Prove it with `ob access prove test_browser --part <unit> --try …`.
5. **Write the driver's steps in each app**: it reads the saved sign-in's path from `ob browser-state
   --profile test`, the browser to launch from `ob browser-state --profile test --channel` and the Playwright
   library to import from `ob browser-state --profile test --module`, never the project's own, opens that
   browser headless with the file as Playwright's `storageState`, and does what a
   user does there on what the unit posts: reads it, clicks its buttons, types a reply, and checks the unit's
   answer.

### Runs at the same time

Several agents verify at once, so a driver's run never touches what another run uses. Each run gets its
own copy of everything it can: its own environment, its own browser from the saved sign-in, its own
channels or rooms in the outside app (named after the copy, such as `cc-test-demo-<container>`), and its own
branch in a scratch repository, never a reset of a branch another run works on.

A resource that can't be copied, such as one chat app whose events go to whichever copy is connected,
is taken in turns, with the driver's whole run inside the turn. When the project's environments run
through `pixie-env`, the driver runs itself under `pixie-env lock <resource> --wait <seconds> -- bash "$0" "$@"`,
guarded by an environment variable so the second start skips it. Runs on every machine of the account take turns
when the environments are hosted; on local Docker, the runs on this machine do. The oldest waiting run goes next, a
run that waits past the limit exits 75, and a crashed run's turn ends within 30 s. A project without `pixie-env`
uses a kernel lock, `exec 9> ~/.ouroboros/locks/<resource>.lock; flock -w <seconds> 9`, with `9>&-` on commands that
could outlive the driver; it covers runs on this machine only. Holding its turn, the driver takes down whatever a
crashed run left connected to the resource, and fails naming any copy it can't take down.

## Heavy runs

A heavy run (a whole suite, a full build, an image build, a launch, a driver's browser or session) runs in
the place the engineer picked, never on this machine in its stead when they picked Pixie. On Pixie the driver runs its browser or headless session
inside the environment (`pixie-env exec`), as the agent surface already does. What this machine does
start itself, such as the dependency install, goes through
`ob queue run --label "<lane> <activity>" -- <command>`, which waits for its turn in the machine's heavy-run queue, so
one runs at a time. Reading, searching and one test file's run don't wait. Never nest `ob queue run`, and
never wrap `ob access prove` or `ob envd` in it: each takes the lock itself when it runs here. A build
proof or a check whose commands all run in the environment takes no lock, so every lane runs its checks
there at the same time.

## Parking

A lane never writes a question: `need`, `why` and `leadsTo` are facts in plain words, which the main session
turns into one. `need` says what is needed, such as "the worker's deploy route"; `why` says what the unit
can do once it is settled, such as "so /ob:build can ship a merged change"; each option's `leadsTo` says
what choosing it does. Never name the tools inside ob, such as envd, the prover or the lane, in these
words. Give each parked item an `id` of its own, `<lane>-<activity>-<n>`.

| Kind | When | Its options |
| --- | --- | --- |
| `choice` | A setting the repo leaves open, or one only a person knows | The candidates, 2 to 4, each with its evidence in `leadsTo` |
| `contradicted` | A confirmed setting the repo gives another value for | The recorded value and the repo's, each with its evidence |
| `blocker` | A step only the engineer can do: a sign-in, an install that needs root, a read-only role | Done and Skip, with the step in `step` |
| `credential` | A credential the unit needs to run for real and the store doesn't hold | A found file's "Use the one in `<file>`" with its `store` line, "I'll set my own" and Skip; or, with none found, Done and Skip with the storing command in `step` |
| `place` | The unit can't run where the engineer picked as things stand | What would unblock it there, and Skip; never a place the engineer didn't pick |
| `build-fix` | The build fails after its install ran | Fix it now and Skip |

Mark one option `recommended` only when the evidence favours it; a setting only a person knows gets none.
Check that the step each option leads to is possible on this machine before parking the item, and leave
out an option whose step isn't. An item with no possible option is `open`, not parked.

## A broken build

A build is broken when the build itself fails after its install ran. A build that fails only because its
dependencies were never installed is not broken: the install is part of Checks.

A broken build is a `build-fix` item whose `need` names what is broken with the command and the lines of its
output that show it, what the fix touches and about how long it takes, and whose `why` says what ob can't
do for this unit without it. The lane goes on with Deploy and Observe and returns. On Fix it now, the next
message names the fix's branch and its head commit: check that commit out in a worktree of your own,
detached, and run Checks, then Run. On Skip, Checks stays `blocked` and Run is `not picked`.

## The return

```ts
interface LanePlan {                    // the plan phase's return
  lane: string;
  state: "planned";
  checks: { name: string; command: string; targeted: string }[];   // each check's whole and one-file commands, for the brief's place
  envChanges: { file: string; service?: string; change: string; why: string }[];   // the exact lines to add or change, and what needs them
  parked: Parked[];
  open: { activity: Activity; reason: string; fix?: string }[];
}
interface LaneReturn {
  lane: string;
  state: "done" | "blocked";            // done: nothing parked or failing; blocked: something waits
  activities: Partial<Record<Activity, "working" | "desk only" | "parked" | "blocked" | "not picked" | "not needed">>;
  proven: { setting: string; value: unknown; evidence: string }[];   // units.<unit>.<path>, passed with --try; never a check's command
  files: string[];                      // worktree-relative files to copy: each skill folder's files, specs, container builds
  environments: string[];               // each environment the lane used, by name, for the close
  findings: { check: string; unit: string; summary: string }[];
  heavy: string[];                      // a regular expression for each whole command run through ob queue run
  open: { activity: Activity; reason: string; fix?: string }[];       // what still needs work, for the close
  parked: Parked[];
}
interface Parked {
  id: string;                           // <lane>-<activity>-<n>
  kind: "choice" | "contradicted" | "blocker" | "credential" | "place" | "build-fix";
  activity: Activity;
  need: string;                         // what is needed, in plain words
  why: string;                          // what the unit can do once it is settled
  options: { label: string; leadsTo: string; recommended?: boolean; store?: string }[];   // 2 to 4
  step?: string;                        // the engineer's step, as a command: "! fly auth login", "pixie-env secret set STRIPE_KEY"
}
```

Return each, the `LanePlan` and the `LaneReturn`, as your last message, one JSON object and nothing else,
and write the same object to `<run folder>/<lane>.json`. Return the `LaneReturn` once, when every picked
activity is working, parked, blocked or open.
`proven` holds each setting that passed, with its exact `--try` setting and value and the proof's
evidence, such as "pnpm --filter api build exited 0 in 41 s" or "drive.sh exited 0: 6 pages, signed in".

After round two the main session sends `{"answers": [{"id", "picked", "typed"}]}`, one for each of your
parked items. Go on where you stopped: run what each answer unblocks, park nothing new, and return again.
A brief that already holds `answers` starts you after the main session moved to a new process: read your
earlier return from `<run>/<lane>.json` first, then go on the same way.
Whatever still fails or waits on the engineer goes in `open`, for the close.
