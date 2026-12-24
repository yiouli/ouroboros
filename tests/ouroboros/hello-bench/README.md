# hello-bench: plain Claude Code with the ob plugin runs /ob:hello on real repos, on hosted envd

20 open-source Python and TypeScript projects (`cases.json`), each created after 2023-12-01 and each at
least 50K lines of code at its pinned commit. They are spread across:

- parts;
- deploy complexity;
- build and deploy tooling;
- code size;
- stack;
- contributor count.

The review page for the selection is https://claude.ai/artifact/HpAwanpxTZv1pMHuaoPuDq.

The cases run in this worktree's environment on Pixie's hosted envd service, in the compose service `ob`
(`compose.env.yaml`, the same service `run-ob` drives). That service has this worktree at `/repo`, Claude Code,
and the `CLAUDE_CODE_OAUTH_TOKEN` secret. For each case, `hosted/driver.mjs` runs inside it and:

1. checks the repo out at its pinned commit (`sha`) in `/work/<id>/repo`, as a fresh clone would look: `origin`
   is the repo on GitHub, and the default branch, `origin/<default>` and `origin/HEAD` all sit at the commit;
2. runs plain headless Claude Code (`claude-opus-5-6`, effort `medium`) with the plugin from
   `/repo/plugins/ouroboros`, its own config and ob state folders, and claude.ai connectors off, and types
   `/ob:hello`;
3. answers every menu with its recommended option (every recommended option on a multi-select menu), or with
   "your recommendation" when the menu recommends none (`sandbox/answer.mjs`);
4. waits until the session has stopped working:
   - the last turn has ended;
   - Claude Code's background-task list is empty;
   - no /ob:hello lane is running;
   - nothing the session started is still running, after a 10-minute grace (ob's own tool servers do not
     count);
   - nothing has arrived for 30 s;
5. ends the case as done when the last message is /ob:hello's close, the only message that names
   `.ouroboros/profile.yaml`. Otherwise it replies "your recommendation" and waits again; after
   `--max-replies` (5) the case ends as stalled. There is no judge;
6. packs the results into `/work/<id>/out.tgz`.

The evals' shared remote runner, `tests/ouroboros/hosted/run.mjs`, does the rest from this machine. It runs
`pixie-env up`, which rebuilds the `ob` image from this worktree's code, and runs `hosted/setup.sh` there once. It
then starts every case's driver at once (or `--parallel N` at a time), polls their status, and copies each case's
results out as it finishes. `pixie-env exec` redacts secret-looking text in what it prints, so results come out as
hex chunks checked by their sha256.

## Running

```sh
pixie-env ls                                   # signed in to the hosted service
pixie-env secret list                          # lists CLAUDE_CODE_OAUTH_TOKEN; else:
pixie-env secret set CLAUDE_CODE_OAUTH_TOKEN   # a `claude setup-token` token, then pixie-env up again
node tests/ouroboros/hosted/run.mjs hello-bench --case sqlnoir   # one case
node tests/ouroboros/hosted/run.mjs hello-bench                  # all 20, at once
pixie-env down "$(pixie-env status | awk 'NR==1{print $1}')" --wait 600   # when finished
```

Options:

- `--parallel N`;
- `--model`, `--effort`;
- `--max-replies` (5), `--timeout-min` (180), `--quiet-sec` (30);
- `--poll-sec` (60);
- `--out <dir>`.

Each case writes to `~/.cache/ob-hello-bench/runs/<time>/<case id>/`:

| file | what |
|---|---|
| `result.json` | status (done, stalled, timeout, crashed, error), minutes, replies, questions asked and how many took a recommended option, whether the profile was written, change size, the plugin commit |
| `ouroboros/` | the `.ouroboros/` folder the sitting left in the repo |
| `changes.patch` | everything the sitting changed from the pinned commit (built envs such as node_modules or .venv left out) |
| `last-message.md` | the last message: the close when the case is done |
| `answers.jsonl` | every question asked and the answer given |
| `stream.jsonl` | the session's stream-json, with the runner's messages and verdicts |
| `transcripts/` | Claude Code's own transcripts, lanes included |
| `ob-state/` | ob's state folder: the sitting's run record and each lane's return |
| `runner.log` | the driver's log |

`summary.json` and `runner.log` in the run folder cover every case. Each case is also saved to the private results
repo, `yiouli/ob-eval-results`, under `hello-bench/runs/<time>/<case id>/`, as soon as it is copied out.

## What the environment can't do

The `ob` service has no `gh` login, no git push access, no cloud account, no Docker daemon and no systemd. So
/ob:hello's steps that need these end parked, and its close lists them as still needed. Those steps include:

- opening pull requests;
- proving a local environment through envd;
- signing in to a hosted envd from inside the service;
- deploying.

This is the same as a new engineer's first sitting before they sign in to anything.

## Rebuilding the cases

The selection scripts live outside the repo, in `~/.cache/ob-hello-eval-pool/`:

- `probe.py` counts code lines and reads the deploy setup at a repo's head;
- `pick.py` gates the pool (at least 300 stars, at least 2 contributors, not on `exclude.txt`) and
  picks the 20 that spread most evenly.

Known gaps:

- Only about 270 of the 1,458 searched repos were probed before selection.
- The parts, deploy and tooling labels come from file patterns, and only the stacks were checked by hand.
- Most repos are AI agent or LLM tooling.
