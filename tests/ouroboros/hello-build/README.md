# hello-build: /ob:hello, then /ob:build, on a full-stack application, on hosted envd

hello-build runs ob the way an engineer starts with it. It runs /ob:hello on a pinned full-stack application, then
asks /ob:build for a small change on a page users see. Its one case, in `cases.json`, is LibreDB Studio, an SQL IDE
from hello-bench, at the commit hello-bench pins. The change it asks for is a show-or-hide button on the login page's
password field.

Nothing the eval runs is on the machine that starts it. Each case runs in the `ob` service of this worktree's
environment on Pixie's hosted envd service, through the evals' shared remote runner, `tests/ouroboros/hosted/run.mjs`.
That service stands in for the engineer's machine, so the case answers /ob:hello's "where should I do that work"
with "On this machine". For each case, `hosted/driver.mjs` runs inside the service and:

1. resets the case's private copy (`copy`, such as `yiouli/ob-eval-libredb-studio`) to the pinned tree, alone on
   `main`, with every other branch deleted and every open pull request closed, and clones it;
2. runs /ob:hello in headless Claude Code with this worktree's plugin. Each question takes the case's answer, or
   else its recommended option. A sitting that stops with work still running is told to wait for it and finish, up
   to twice;
3. runs `/ob:build <the case's request>`, and tells a build that stops to ask to carry on with its recommendation,
   up to three times.

The case passes when /ob:hello writes `.ouroboros/profile.yaml` with a run skill and a check skill, and /ob:build
opens a pull request on the copy whose Proof section carries a picture.

`hosted/setup.sh` gives the service what the engineer's machine would have:

- the real `gh`, in `/opt/gh/bin`, which only this driver puts on `PATH`. The other evals keep the image's fake `gh`;
- Google Chrome, for ob's test browser.

The driver's `gh` and `git push` sign in with the project's `GH_SCRATCH_TOKEN` secret, which must be able to write
the copy's contents, pull requests and issues.

## Running

```sh
pixie-env secret list                                  # names CLAUDE_CODE_OAUTH_TOKEN and GH_SCRATCH_TOKEN
node tests/ouroboros/hosted/run.mjs hello-build        # every case; libredb-studio took 36 minutes
pixie-env exec "$(pixie-env status | awk 'NR==1{print $1}')" ob -- node tests/ouroboros/hello-build/hosted/driver.mjs --check-cases
```

The last line checks the cases load, with no session.

Each case writes to `~/.cache/ob-hello-build/runs/<time>/<case id>/`, and is also saved to the private results repo,
`yiouli/ob-eval-results`, under `hello-build/runs/<time>/<case id>/`:

| file | what |
|---|---|
| `result.json` | status (passed, failed, error), minutes, the host it ran on, each check with its result, the pull requests /ob:build opened |
| `hello-last-message.md`, `build-last-message.md` | each session's last message |
| `ob-state/` | ob's state folder, with each session's transcript (`transcript-*.jsonl`) and work record |
| `ouroboros/`, `skills/` | the `.ouroboros/` folder and the skills /ob:hello wrote |
| `runner.log` | the driver's log |
