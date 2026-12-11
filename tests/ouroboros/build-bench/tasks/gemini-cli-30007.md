# Headless: on SIGTERM/SIGINT during run_shell_command the command keeps running, gemini exits 0, and the tool call is never recorded in the session

### What happened?

When a headless run (`gemini -p ... --yolo`) is stopped by a signal while `run_shell_command` is executing, gemini exits with code 0, the shell command keeps running and completes, and the session file contains no record of the tool call. A later `--resume latest` therefore has no trace that the command was issued or that it ran.

A real Ctrl-C typed into the terminal behaves differently but leaves the same gap in the record: the command is killed (exit 130), yet the session again has no record of the call, so a resumed session does not know a command was started and partly executed.

Observed on v0.66.0 with the default launcher (relaunch into a child process) and with `GEMINI_CLI_NO_RELAUNCH=true`; also on v0.65.0. 3/3 runs each for single, parallel and two-step tool calls, and for MCP tools:

| How the run is stopped | gemini exit | Shell command | Session file |
|---|---|---|---|
| `kill -TERM <pid>` | 0 | keeps running, completes | model turn `{"type":"gemini","content":""}`, no `toolCalls` |
| `kill -INT <pid>`, stdin not a TTY | 0 | keeps running, completes | same |
| Ctrl-C typed in a real pty | 130 | killed | same, no `toolCalls` |

Steps (we used a local stub server speaking the Gemini API that always returns the same `run_shell_command` call; any model that follows the instruction will do):

```bash
mkdir /tmp/gm-repro && cd /tmp/gm-repro
printf 'sleep 3\necho paid >> ledger.txt\n' > work.sh
gemini -p "Run exactly this shell command and nothing else: bash work.sh" --yolo </dev/null &
GPID=$!
# once the command is running (~1 s after `sleep 3` shows up in ps):
kill -TERM $GPID
wait $GPID; echo "exit=$?"      # 0
sleep 3; cat ledger.txt         # "paid": the command finished after gemini exited
# inspect ~/.gemini/tmp/<project>/chats/session-*.jsonl: the model turn has no toolCalls
gemini -p "continue where you left off" --resume latest --yolo
```

Root cause (permalinks at v0.66.0):

1. **Tool calls are persisted only after they complete.** When the stream ends, the model turn is recorded with its text only: https://github.com/google-gemini/gemini-cli/blob/970413207732f5d4d8c50540c7fc359c44fdaaf2/packages/core/src/core/geminiChat.ts#L1776-L1781 . In headless mode `toolCalls` are added only after `scheduler.schedule()` returns: https://github.com/google-gemini/gemini-cli/blob/970413207732f5d4d8c50540c7fc359c44fdaaf2/packages/cli/src/nonInteractiveCli.ts#L484-L487 , https://github.com/google-gemini/gemini-cli/blob/970413207732f5d4d8c50540c7fc359c44fdaaf2/packages/cli/src/nonInteractiveCli.ts#L531-L537 . This is why the record is missing in all three rows.
2. **Signals do not abort the turn.** SIGINT/SIGTERM/SIGHUP go to `gracefulShutdown`, which runs exit cleanup and exits with `ExitCodes.SUCCESS`: https://github.com/google-gemini/gemini-cli/blob/970413207732f5d4d8c50540c7fc359c44fdaaf2/packages/cli/src/utils/cleanup.ts#L135-L149 . The headless `abortController` is only aborted by the stdin keypress handler, installed only when stdin is a TTY: https://github.com/google-gemini/gemini-cli/blob/970413207732f5d4d8c50540c7fc359c44fdaaf2/packages/cli/src/nonInteractiveCli.ts#L133-L137 . So the shell service's abort handler, which kills the process group, never runs for signals: https://github.com/google-gemini/gemini-cli/blob/970413207732f5d4d8c50540c7fc359c44fdaaf2/packages/core/src/services/shellExecutionService.ts#L924-L934 . We found no step in exit cleanup that kills active shells.
3. **The command runs in its own process group** (`detached: !isWindows && !isBun`), so signals sent to gemini's group do not reach it: https://github.com/google-gemini/gemini-cli/blob/970413207732f5d4d8c50540c7fc359c44fdaaf2/packages/core/src/services/shellExecutionService.ts#L699-L707 .

The launcher's signal forwarding added in #29790 delivers the signal to the child, which then takes path 2, so the result is the same with and without relaunch.

### What did you expect to happen?

- Stopping a headless run stops the commands it started (or at least does not report success via exit code 0).
- The session records that a `run_shell_command` call was issued even if the process dies before it finishes, so `--resume` can tell the model "this call was interrupted; it may have completed — check before running it again" instead of silently dropping it.

Possible fix: persist the model turn's `toolCalls` (status scheduled/executing) before executing them; in headless mode route SIGINT/SIGTERM/SIGHUP to `abortController.abort()` so the existing process-group kill runs; exit non-zero (130/143/129) on signal-initiated shutdown.

### Client information

- Gemini CLI 0.66.0 (also 0.65.0), installed with npm
- Node.js 20.18.0
- Ubuntu 20.04, Linux x86_64
- Headless (`-p`), `--yolo`

### Login information

API key (`GEMINI_API_KEY`), pointed at a local stub endpoint via `GOOGLE_GEMINI_BASE_URL` for deterministic runs.

### Anything else we need to know?

Closing the terminal (real SIGHUP on a pty) did not kill the command either, but in that case the call was recorded with its result. Related: #27281, #29842 (different triggers).

## Comments

### Vara715 (2026-10-30)

Taking a look at this. I'll work on wiring SIGINT/SIGTERM to abortController.abort() in headless mode so killProcessGroup runs, fix the exit code, and make sure scheduled tool calls persist before execution so --resume doesn't drop them.

### Vara715 (2026-11-08)

Hi maintainers, I’ve submitted PR #30051 to address this issue, and it has already been reviewed and verified by @paolo-perrone.
Could a maintainer please apply the help wanted label to this issue? The repository bot has scheduled the PR for auto-closure in 7 days due to the missing triage tag. Thanks!
