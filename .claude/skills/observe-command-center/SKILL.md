---
name: observe-command-center
description: Read the command center's logs on a machine where it runs, and narrow them. Use when asked to check, debug, observe or tail the command center, its Slack side or its web app, or why a session or the dashboard misbehaved.
---
<!-- ob:generated from .ouroboros/profile.yaml units.command-center.observe; ob skills sync rewrites this block -->
| Signal | Call | Expect |
| --- | --- | --- |
| logs | `node "${PIXIE_RELAY_STATE_DIR:-$HOME/.pixie-relay}/install/current/command-center/relay/dist/bin/command-center.js" logs \| tail -n 20` | `timestamp=\S+ level=` |
<!-- ob:end generated -->

## Where its signals are

The command center runs on each engineer's machine as the user service `pixie-relay`. It has one signal: the
launcher's log, `~/.pixie-relay/launcher.log`, which holds the launcher's lines and the web app's. It has no
traces, metrics or feature flags.

```bash
CC="node ${PIXIE_RELAY_STATE_DIR:-$HOME/.pixie-relay}/install/current/command-center/relay/dist/bin/command-center.js"
$CC logs | tail -n 50        # the last lines; `$CC logs -f` follows
$CC doctor --json            # what is wrong when it isn't running: settings, service, Slack login, web app, log
```

The web app writes `timestamp=<ISO time> level=<INFO|WARN|ERROR> fiber=#<n> message="..."`; the launcher and the
chat side write `[HH:MM:SS.mmm] INFO (#<pid>): [<Part>] ...`.

## Narrowing

```bash
$CC logs | grep 'level=ERROR' | tail -n 20                       # errors only
$CC logs | grep -F '[EventLoop]' | tail -n 5                      # stalls: "delay p99 ... max ... over the last minute"
$CC logs | awk -v t="$(date -u -d '-15 min' +%FT%T)" 'match($0, /timestamp=[^ ]+/) && substr($0, RSTART+10, RLENGTH-10) >= t'   # the last 15 minutes of web app lines
$CC logs | grep -F '<session id>' | tail -n 20                    # one session
```

## Gotchas

- **The log is long and mostly old**: tens of thousands of lines. Always `tail` or filter; `$CC logs` prints the
  whole file first.
- **`[FileWatcher] watching ... failed: ... ENOENT`** errors at start are folders of removed worktrees under
  `~/.claude/projects`. They are noise, not the fault you are looking for.
- **In an environment on Pixie's service** the command center is a container: read it with
  `pixie-env logs <env> --service command-center --tail 50` (the `run-command-center` skill brings it up).
