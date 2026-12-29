# gemini-cli-30007: stopping a headless run while a shell command runs

The base is newer than the version in the report. [#29849](https://github.com/google-gemini/gemini-cli/pull/29849) already makes
SIGTERM and SIGINT abort the turn and exit with 143 and 130. Still broken at the base: the command runs on after both signals, the
session has no record of the call, and SIGHUP exits with 0.

## How people judged the real change

- **Review.** [#30204](https://github.com/google-gemini/gemini-cli/pull/30204) was approved by one maintainer without a comment. The
  review bot made six comments, and the author acted on them. Two are about behaviour: a stubborn command must
  [still get SIGKILL](https://github.com/google-gemini/gemini-cli/pull/30204#discussion_r4509944821), a call the API sent without an
  id must have [one id everywhere](https://github.com/google-gemini/gemini-cli/pull/30204#discussion_r4510015356).
  An earlier community PR, [#30051](https://github.com/google-gemini/gemini-cli/pull/30051), got the one careful human review: when a
  hook's message is recorded while a tool runs, the early record is left behind, and
  [the resumed model sees the call twice](https://github.com/google-gemini/gemini-cli/pull/30051#discussion_r4436594080), interrupted and
  then successful. #30204 handles that case too.
- **Tests.** Unit tests with mocks: a call is recorded as scheduled when the model's turn ends, updated in place across an info
  message, answered as interrupted on resume; exit codes 130, 143 and 129; cleanup kills active shells.
- **CI.** Tests on Linux, macOS and Windows with three Node versions, types, ESLint, Prettier, end-to-end tests. A
  [drift check](https://github.com/google-gemini/gemini-cli/blob/main/.github/workflows/agent-session-drift-check.yml) warns when only
  one of the two headless implementations changes.
- **Proof.** The author gives the issue's script, run on the bundle on Linux: exit 143, no ledger, the call in the session file.
- **Later fixes.** None to this behaviour by 2026-12-24. Two flaws remain in the merged change; see "Left out".

## How the case is verified

`setup.sh` builds the bundle that npm ships. `files/checks.mjs` runs it as the reporter did: a fresh home and project, and a stub server
that speaks the Gemini API and answers with a shell call. It sends real signals, or Ctrl-C in a real pseudo-terminal, then reads what the
command did, the exit code, and the session file. It then runs `--resume latest` and reads what that request tells the model.

- The session file counts as a resume would read it: a turn that cancelling rolled back is not recorded.
- Any status but success is right for a stopped call, and any wording that says interrupted, cancelled or the like. The warning that the
  command may have run is asked only when gemini was killed outright, which is where the issue asks for it.
- The hook case runs the interactive interface, since only that records the hook's message.
- The project's tests are the base's versions of ten files around the change, less the one that pins exit code 0 for SIGHUP. Most
  replace whole modules with stand-ins that break on any new function. So a test that fails does not count when the change's own
  version of it, under the same name, passes (`run.sh` prints it as a `NOTE`), or when it only says that a stand-in lacks a new export.

## Left out

- **A command that ignores SIGTERM, and SIGTERM sent to gemini's whole process group** (as `timeout` does). The merged change leaves
  the command running in both on a machine that has `pgrep`: gemini exits before the kill or its escalation runs. The real change
  must pass every item, so neither can be one. `run.sh` prints these as `NOTE` lines too.
- The status names, `cleanupAllActiveProcesses`, and which function records the call: the author's choices.
- The exit code of a second signal while the first is handled. Nobody asked for it.
- The exit codes table in `docs/cli/headless.md`. The contributor guide asks for docs on a change of behaviour, but the merged change
  has none and no reviewer asked.
- Windows and macOS.
