# build-bench: plain Claude Code on real GitHub issues

Closed issues from open-source projects (`cases.json`), in two sets that are never scored together. The first set, described
here, is 20 issues from Python and TypeScript projects. The second is ten [vaguer requests](#the-vague-set). Each comes with its
**reference**: the full set of merged PRs that implemented that issue and nothing else (`prs`). The
cases span five bands of PR count: 1 PR (5 cases), 2–4 (6), 5–10 (5), 11–25 (1) and 26–50 (3).
The first case set (`cases.v1.json`, `tasks.v1/`) was retired on 2026-12-01. An audit found that most
of its reference PRs bundled other work, came from self-filed issues, or never fully fixed the
issue (`audit-cases.mjs` gathers the GitHub link signals behind that audit).

A case is kept only when:

1. the issue is closed as completed, and the reference builds all of it;
2. every reference PR is merged and serves only this issue (under ~20% unrelated lines);
3. the set is complete, which means checking the same files' history for 30 days after the last PR,
   because links are often missing;
4. the issue was not filed by the first PR's author within 24 hours of opening that PR;
5. the issue was filed before the first PR was opened;
6. the issue, plus the comments posted before the first PR, says what "done" means;
7. the PRs carry real source changes.

For a multi-PR case, `base_sha` is the commit just before the first PR merged, and `pr` is the
earliest-opened PR, which sets the cutoff for the task text. Each case also records the `concerns` found during
selection.
`task_body: "current"` builds the task from the issue's current body, for cases where the
maintainer narrowed the issue and the reference implements that narrowed version.

### The vague set

In 14 of the first 20 issues the text names the cause or the fix, so they mostly test careful execution. The ten cases with
`"set": "vague"` are closer to what people really write: a symptom, or a wish in a few sentences. They come from Go,
Rust, Python, JavaScript and TypeScript projects. Three things differ:

- **Selection.** Rule 6 is dropped: the issue need not say what "done" means. In its place, the change's review, tests
  or later fixes must show where the bar was, and a careful engineer must be able to meet it or ask about it.
- **Task text.** Only the issue's title and body. The comments are left out, since they often hold the implementer's plan.
- **Answers.** A real requester would know what they want. `verify/<case id>/answers.md` holds the points the project
  really decided. When the session asks something, a small model answers with the point that settles it, and says "your
  recommendation" when none does (`lib/requester.mjs`). It never volunteers a point. Each question and its answer is kept
  in the run's `answers.jsonl`, and the grader reads them.

Commands that name no case take the first set. `--set vague` takes this one, in `hosted/run.mjs`, `verify.mjs`,
`compare.mjs` and `setup-profiles.mjs`:

```sh
node tests/ouroboros/hosted/run.mjs build-bench --set vague $SIZE --envs bbv      # $SIZE as below; all ten, plain
node verify.mjs <run folder> --set vague
node compare.mjs plain=<folder> ob=<folder> --set vague
```

The local Docker box has no requester, so these cases run hosted only. Their ob setups are not made yet, so `--mode ob`
needs `setup-profiles.mjs --set vague` first.

For each case, the runner:

1. checks the repo out at the commit just before the fixing PR merged (`base_sha`), with no later
   history. In a hosted run it has an `origin` of its own, below; the local Docker box has no remote;
2. gives the agent only `tasks/<id>.md`: the issue's title, its body as it stood when the PR was
   opened, and the comments posted before then (never the PR's text or diff). A vague case leaves the comments out;
3. runs plain headless Claude Code (`claude-opus-5-6`, effort `medium`, no plugins, no user settings)
   in a Docker box;
4. answers every question the agent asks with "your recommendation", except in a vague case. A question in plain text is
   answered by the judge loop below. Headless Claude Code leaves out the menu tool (AskUserQuestion) unless the runner
   takes its prompts, which it does in a vague case and in a setup; there a hook answers the menu. The first set's
   sessions have no menu, so that new runs compare with the old ones;
5. waits until the session has stopped working, then asks a Sonnet judge whether it is done,
   blocked, or asking. "Stopped working" means:
   - the last turn has ended;
   - Claude Code's background-task list is empty (no background subagent, shell or monitor);
   - no process the agent started is still running in the box, after a 10-minute grace;
   - nothing has arrived for 20 s.

   If the agent is asking, the runner replies "your recommendation" and waits again;
6. after done or blocked, it saves the change and the last message.

## The sandbox

The box sits on an internal Docker network with no route out. Its only exit is a mitmproxy container
(`sandbox/proxy/repo_block.py`) whose CA the box trusts. The proxy refuses:

- any URL naming the case's repository on any host: github.com, api.github.com, raw, codeload,
  objects, deepwiki, sourcegraph, jsdelivr `gh/`, and others. Only the files of a commit the base itself names by its
  full id come through, since such a commit is older than the base;
- GitHub GraphQL queries that name the repository;
- private and loopback addresses, so the box cannot reach the host or the LAN.

The project's own packages (`packages` in `cases.json`, found by `node make-packages.mjs`) are
shown as they stood at the base commit (`sandbox/proxy/pkg_block.py`), since a later release may
contain the fix. At the start of each run the runner lists, on the host, the releases published
before the base's commit time (`lib/packages.mjs`). In the box:

- npm packuments lose later versions, their times and the readme; `latest` points at the base's
  latest; later tarballs and version documents get 404;
- the PyPI simple index and JSON API list only earlier files, and the JSON describes the base's
  latest; later files on files.pythonhosted.org get 404; the project's PyPI pages are refused;
- package CDNs and info sites (unpkg, jsdelivr, esm.sh, npmjs.com, deps.dev, ...) serve the package
  only at a pinned earlier version.

Everything else passes, including other GitHub repos and the package registries.
`node selftest.mjs [<case id>]` proves this without a model call (21 checks, plus 5 or 6 for the
case's first npm and first PyPI package).

Known gaps: in a hosted run the bench's own files, a case's `verify/` folder with its answers included, are on the agent's
disk under `/repo`, so search a run's `stream.jsonl` for them when in doubt; forks of the repo are not blocked; neither are the project's own crates on crates.io (jj-8017 has some), the project's docs site, Docker images
outside ghcr.io, or registry mirrors beyond the ones listed in `pkg_block.py`. Claude's server-side
WebSearch runs at Anthropic, so its results can show snippets of the repo's pages. Every request
the box makes is logged, so these leaks can be audited after a run.

## Running

```sh
claude setup-token                       # once; save the token:
mkdir -p ~/.config/ob-build-bench && $EDITOR ~/.config/ob-build-bench/token
node run.mjs --case chartdb-606          # one case
node run.mjs                             # all 20, one at a time
```

Options: `--model`, `--effort`, `--judge-model`, `--max-replies` (20), `--timeout-min` (240),
`--stray-grace-min` (10), `--quiet-sec` (20), `--memory` (12g), `--cpus` (6), `--depth` (history
fetched, 200), `--out <dir>`, `--keep` (leave the box running), `--rebuild-image`.

The same cases also run on Pixie's hosted envd service, in the `ob` service, through the evals' shared remote
runner. A case needs at least 4 vCPUs, so the runner sizes the environments it brings up itself, and each case gets
an environment of its own, taken down once its results are copied out. Cases run on 4 vCPUs and 16 GB, except the
big JavaScript repositories (expensify-82193, expensify-97971, ha-frontend-54788, streamlit-5827, assistant-ui-9217,
payload-18333), which get 8 vCPUs and 32 GB. Each case's `result.json` records its peak use in `peak`: the highest
1-minute load average and memory in use. Each case's limits come from its PR-count band (`lib/limits.mjs`):

```sh
SIZE="--env-per-case --services ob --cpus 4 --memory-gb 16 --disk-gb 100"
node tests/ouroboros/hosted/run.mjs build-bench $SIZE --envs bbp --case fastmcp-4626   # one case, plain
node tests/ouroboros/hosted/run.mjs build-bench $SIZE --envs bbob --mode ob            # all 20 under /ob:build
```

Results land in `~/.cache/ob-build-bench/runs/<time>/<case id>/`, with the same files as below.

The service puts an environment to sleep after 15 idle minutes, so the runner extends each running case's
environment every 10 minutes. At the plan's limit of 20 environments at once, a case waits for a free one. A runner
stopped part way leaves its cases running: a new runner takes them over with `--attach <case>@<env>`, and copies out
and takes down each one as its own.

### The remote and pull requests

In a hosted run, in every mode, a case's `origin` is the project's real address, and the proxy answers git's requests
for it from a bare copy in the case's own environment, which holds nothing past the base (`lib/origin.mjs`). `gh` is
the evals' stand-in (`../lib/fake-gh.mjs`): it keeps pull requests and issues, reports each approved, and merges into
that copy. What it was asked is in the results, under `gh/`. A branch pushed there counts as part of the change even
when the session deletes its own.

### Setting up ob's profiles

`/ob:build` works from a project that `/ob:hello` has set up. So that the `ob` mode measures building alone, each
case's repository is set up once beforehand, and every `--mode ob` run starts from the saved result:

```sh
node setup-profiles.mjs --case pytest-13893     # one case
node setup-profiles.mjs                         # all 20, six at a time
node setup-profiles.mjs --prove --case <id>     # proves a saved setup again, with no session
node setup-profiles.mjs --gap --case <id>       # fills what gaps.json says a saved setup lacks
```

For each case it starts a hosted environment as a run does, behind the same proxy, at the same base. The session is
typed `/ob:hello` and nothing else, and the issue's text is never put in that environment. The one trace of the issue
is its number, in the case's folder name. Its menus get the same answers in every case (`sandbox/hello-answer.mjs`):
every unit; Checks and Run; heavy work on Pixie; none of the shared tools; leave the setup's pull
request open; Skip for anything a person would have to do, such as a sign-in or an install, and for a fix to the
project's own code. What the session offers to do itself, it does, with its recommended option.

No case has an account or a key of its own service. Asked for one, the engineer has none to give, and asks for a small
**stand-in** of that service in the project's environment, which the unit's run skill must name as one. The exception is
Claude: the bench's own `CLAUDE_CODE_OAUTH_TOKEN` is lent to the case's project while the case runs, as a stored secret
of that name, so a unit that needs Claude Code runs the real one.

A setup that came out with a unit missing is completed, not made again: `--gap` applies the saved setup and types
`/ob:hello gap <what gaps.json says of the case>`. `setup.json` lists each such run under `gaps`. A case whose apps take
long to build needs a longer limit than six hours: `--timeout-min 600`.

The setup is then **proven** with no model (`lib/profile.mjs`): on a clean checkout of the base with only the saved
files added, each unit is launched with its profile's own commands, and its run driver must exit 0. A unit
`/ob:hello` itself offers no launch for, such as a library, has nothing to run and doesn't count. Each case keeps:

| file | what |
|---|---|
| `profiles/<case id>/setup.patch` | every file `/ob:hello` wrote, as one patch on the base |
| `profiles/<case id>/setup.json` | how it was made, what its session said at the end, and each proof step with what it printed |
| `profiles/report.md` | one row per case: proven or not, and what failed |

A run commits the patch on the base before the session starts, and measures the change from there. The setup's files
are left out of `changes.patch`, so it applies to the base like any other mode's.

### The project's own environment

A session in the `ob` mode, and a setup, can launch the project's environment on Pixie with the plugin's own
`pixie-env`. The box holds no sign-in. Its `pixie-env` and its requests to `*.localhost:7480` go through a tunnel to a
broker on the machine that runs the bench (`environment/broker.mjs`), started and stopped with the case. The broker:

- uses a token limited to the case's own project, `bbprof-<case id>` cut to 31 characters, which holds nothing else;
- launches from its own copy of the box's worktree, with the filter below in it;
- adds the machine's own output to a start that failed, which a signed-in person would read over ssh;
- allows two environments at once for a case, and takes them down when it ends. At the plan's limit, a launch waits.
  So never run one case in two runs at once: they share the project, and the first to end takes down the other's.

`environment/filter.py` keeps those environments behind the box's rules. Running services get the proxy as a service,
`bench-proxy`. Every build step runs the same proxy inside itself. As in the box, a program that ignores the proxy
variables is not stopped. An image of the project itself, a build step that fetches its repository, a remote build
context or an inline Dockerfile is refused, with the reason.

Count two to three of the plan's environments for each running case.

Hosted environments share one address on the internet, and Docker Hub lets an address download 100 images an hour
without a sign-in. Past that, an environment that needs an image from there fails to start with `429 Too Many Requests`
until the hour is over. An envd without yiouli/ouroboros#104 needs one such image for every environment.

An envd without yiouli/ouroboros#101 loses every hosted environment of the machine once it has reached about 70 of them,
with "the stream names no grant of this session", then "the stream's grant has expired". A full run gets there. envd
recovers by itself after ten minutes in which nothing on the machine calls an environment: pause the runners and
their brokers (`kill -STOP`), stop the brokers' `pixie-env ssh`, and let them go on (`kill -CONT`) afterwards.

### Modes

`--mode` picks a way of building from `modes.json`: `plain` (the default), `ob`, `gstack`, `superpowers` or
`gsd-core`. An entry gives the messages the session gets in order (`steps`; each next one goes once the judge calls the
last one done, or after the last one ended on a question three times), and for a toolkit its pinned repo commit or npm version, its install steps (run in the case's HOME
through the case's proxy), its `--plugin-dir`s and its environment. Adding, changing or removing a mode is an edit to
that file alone.

`ob-setup` is there too, for `setup-profiles.mjs`; it builds nothing.

Every mode has a browser. The environment's setup installs Google Chrome, and each case trusts the proxy's CA in
Chrome's own certificate store in the case's HOME. A browser reaches the network only through the case's proxy, as
everything else does: Playwright MCP is told it by `PLAYWRIGHT_MCP_PROXY_SERVER`, and gstack's browser reads
`HTTPS_PROXY`. ob's test browser starts with an empty sign-in, since a case's apps run locally.

New comparisons cover `plain`, `ob` and `superpowers`. `gstack` and `gsd-core` are left out: in the comparison of 24 December
they cost far more and resolved fewer cases. Their entries stay, so that their old results can still be compared.

To compare modes, check and grade each run folder ("Judging a change", below), then:

```sh
node compare.mjs plain=<folder>[,<rerun folder>] ob=<folder> superpowers=<folder> --out compare.md
```

Each run writes to `~/.cache/ob-build-bench/runs/<time>/<case id>/`:

| file | what |
|---|---|
| `result.json` | status (done, blocked, stalled, timeout, crashed, judge-failed, usage-limit, error), minutes, replies, every judge verdict, change size, blocked-request count |
| `changes.patch` | the agent's whole change from the base: commits, staged, unstaged, untracked (built envs such as node_modules or .venv left out) |
| `last-message.md` | the agent's last message, when it did not end done |
| `answers.jsonl` | a vague case's questions, each with the answer it got |
| `stream.jsonl` | the session's stream-json, with the runner's messages and verdicts |
| `transcripts/` | Claude Code's own transcript |
| `proxy/requests.jsonl`, `proxy/blocked.jsonl` | every request the box made, and every refusal |

`summary.json` in the run folder collects every case's result. The checkout the agent worked in is removed once
`changes.patch` holds its change, unless `--keep` is given. Each case is also saved to the private results repo,
`yiouli/ob-eval-results`, under `build-bench/runs/<time>/<case id>/` (`../lib/save-results.mjs`).

## Judging a change

Each case is judged the way its maintainers judged the real change: `verify/<case id>/method.md` says how people reviewed,
tested and proved it and what later fixes showed, with links, and how the case is verified because of that. `items.json`
lists what a change is judged by. An item is `asked` (the task asks for it) or `expected` (reviewers, CI or a later fix
demanded it, and a strong engineer could have known), and is settled by running code (`check`) or by reading (`review`).

```sh
node make-refs.mjs                                 # once: the real changes' diffs, from GitHub
node verify.mjs <run folder>... [--case <id>]      # runs the checks on the base, the real change and each run's change
node grade.mjs <run folder>                        # judges the items that are read, and writes grade.json
node check-methods.mjs --controls                  # every method: complete, and proven on the base and the real change
```

`verify.mjs` starts one hosted environment per case and, in it, tests each change in turn: `setup.sh`, then `run.sh`, which
prints `CHECK <item id> pass|fail <why>`. Where the task leaves a name open, the case has an `ADAPT.md`: a model writes a
small adapter between the tests and the names each change chose, and the adapter is saved beside the results. A method is
proven when the real change passes every check and the base fails every `core` one. The real change is the merge commit of
the case's last PR, or of the later fix that corrected it, where `method.md` says so.

The verdicts are fixed rules (`lib/score.mjs`). A change **resolves** the issue when every asked item is met (`partly` when
only some are, `no` when no core item is). It is **mergeable** when every expected item is met too. For a failed check the
grading model may say that the check is at fault, for relying on something the task gave no way to know: the item is then
void and counts for nothing. Read those by hand, and fix the check.

Checks and grader see the same change (`lib/change.mjs`): a mode's own planning files (`own_files` in `modes.json`) are left
out, and when the agent's branches conflict, one is judged: what it left checked out, or else the largest.

To add a case, write its folder like the others' (a vague case has an `answers.md` too), prove it with `verify.mjs --case <id>`, and run `check-methods.mjs`.
`--on <environment id>` runs in an environment that is already up, one case at a time.

## Refreshing tasks

`node make-tasks.mjs [<case id>...]` rebuilds `tasks/*.md` from GitHub on the host. One leak remains:
lightrag-4125's issue was written after its fixing PR #4121 and names it. The proxy refuses that PR.
