# ob drops its queue, measures what sessions run, and nudges heavy work to the remote environment

Ticket: https://github.com/yiouli/ouroboros/issues/69. Requirements: HELLO-R51, HELLO-R53 to HELLO-R62
(HELLO-R50 and HELLO-R52 dropped). The owner's decision: GH-69-D7, corrected by GH-69-D15 and GH-69-D17.
Defaults the owner can correct: GH-69-D9 to GH-69-D14 and GH-69-D16. This replaces
docs/ob/gh-69-queue-interference-only.md.

## Problem

ob has two ways for runs to take turns. envd's lock (`pixie-env lock <name>`) keeps runs that would
interfere on one shared resource apart, across machines, and /ob:hello's drivers already use it for the
Slack test app. ob's own queue (the command center's queue, `ob queue run`, the queue hook and the waits in
`ob access`) instead makes heavy commands take turns on this machine, which caps its use. ob caps no
machine's use (HELLO-R51): its answer to heavy work is the remote environment, which the engineer picks in
/ob:hello. Today that pick isn't saved, which commands are heavy is a list of regular expressions that
/ob:hello appends to and nobody prunes, and nothing tells an agent that starts a heavy command here that the
engineer wanted it in the environment.

## Design

### ob's queue goes

Removed: `packages/ob-cli/src/queue.ts`, the `ob queue` commands, the queue hook, the `queue.commands`
setting, the command center's `/api/queue` routes and its `QueueService`. `ob access` proofs and headless
proof sessions run at once without waiting.

Two places used the queue to avoid a real clash, and each gets its own fix:

- `ob envd project` and `ob envd restart` both rewrite envd's config file and restart envd. They take a
  file lock of their own beside the config file (`<state>/config.yaml.lock`, the pattern of
  `withRecordsLock`), so two never rewrite it at once.
- The environment proof runs the unit's launch and waits for its ready URL. Two proofs of one unit at once
  would clash on its port, or pass on the other's server. Each unit's proof takes a file lock on this machine
  (`<state>/access/launch-<unit>.lock`). Proofs of different units still run at once.

Both use one helper, `withFileLock` (`lock.ts`), which the records worktree's lock now uses too.

Schema version 9 drops `queue.commands`; its migration removes the setting from a version 8 profile.

### What /ob:hello records

- `heavy.place` (enum `local` | `pixie`, project profile): the engineer's `heavy-work` pick (HELLO-R54). The
  lanes' `place.runs` comes from it, and a review reads it instead of asking again.
- `shared.resources` (map, project profile): each resource runs could interfere on, keyed by the name its
  lock uses, with what it is, such as `slack-test-app: the Slack test workspace's one app`
  (HELLO-R53). The lane that writes a driver taking `pixie-env lock <name>` (or the `flock` fallback)
  reports the resource in its return's new `shared`, replacing `heavy`, and /ob:hello records it.
- `/ob:hello gap` takes the same path for a resource a build finds two runs clashing on (GH-69-D13): its
  fix adds the lock to the driver and the resource to `shared.resources`.
- /ob:hello no longer records heavy commands, and lanes no longer run whole checks through `ob queue run`.
- An environment service that runs Claude Code sessions sets `OB_REMOTE_ENV=1` in the environment spec, which
  /ob:hello writes with the rest of the spec (GH-69-D14).

This repository's profile gets `heavy.place: pixie` and `shared.resources.slack-test-app`; its
`compose.env.yaml` sets `OB_REMOTE_ENV=1` on the `ob` service.

### Measuring what sessions run

Each Bash call an agent makes in an ob project is measured by a process outside the session (HELLO-R58).
ob's PreToolUse hook on Bash starts `ob usage watch` detached and returns at once. The watcher:

1. Finds the shell Claude Code starts for the call: a child of the session's `claude` process (the hook's
   nearest `claude` ancestor) whose command line holds `eval '<the command>'`, polled every 200 ms for up to
   10 s. Not found means nothing is recorded.
2. Samples that shell's whole process tree every second until the shell exits: memory as the tree's summed
   resident size, CPU as the tree's CPU seconds over the interval (in cores), and disk as the tree's read
   and write bytes over the interval (`/proc/<pid>/io`). It keeps each one's peak. Only Linux is measured
   for now: elsewhere the watcher records nothing, so the hook never nudges there.
3. On exit, raises the stored peaks for the command's pattern, and adds one to its run count.

A command that ends before the first sample records nothing. That is fine: it can't be heavy.

**Where it is kept (HELLO-R55).** One file per project on the machine:
`<OB_STATE_HOME>/<owner__repo>/usage.json` (`repoStateDir`), mapping each pattern to `{ cpu, memoryGb,
diskMbps, runs, last }`. Each write takes the file's lock, reads, raises, writes a temporary file and renames
it, so parallel watchers never lose a peak. Numbers measured here never leave the machine (GH-69-D17).

**Patterns (HELLO-R60 to HELLO-R62).** A command's pattern is built from its parts separated by `&&`, `||`,
`;` and `|`, each reduced to a short safe form, then joined with ` && ` in order, leaving out `cd`, `echo`,
`export`, `true` and other builtins that do no work. A part's safe form:

- Leading `VAR=value` assignments and wrappers (`env`, `time`, `nice`, `timeout <n>`, `sudo`) are dropped.
- The program's base name, such as `pnpm` from `/usr/bin/pnpm`.
- Then the first plain word (lowercase letters, digits, `-`, `_`, `:`, `.`, at most 24 characters, no run
  of 4 or more digits), past flags and a long flag's value, up to `--`: `pnpm test`, `make lint`, `git status`.
  A long flag takes the word after it as its value when that word isn't plain, or when another plain word
  follows, so `pnpm --filter web test` is `pnpm test` and `pnpm --no-bail test` is too. After `run`, `exec` or
  `x`, one more such word: `pnpm run build`.
- For an interpreter (`bash`, `sh`, `node`, `python`, `python3`, `tsx`), its script instead, when it is a
  path inside the repo made of plain path characters: `bash tests/ouroboros/evals.sh`.

Everything else is left out: flags, their values, file arguments, quoted text and numbers. So
`pnpm --filter @pixie/ob-cli test` and `pnpm test` share `pnpm test` (HELLO-R60), and
`API_KEY=… node scripts/seed.js --token=…` is `node scripts/seed.js` (HELLO-R61). A pattern that ob's
redaction finds a token in is dropped, never stored. `pnpm test` and `pnpm install` stay apart, and so do
`pnpm install && pnpm test` and `pnpm test` (HELLO-R62).

**`ob usage`** prints the project's patterns on this machine with their peaks, runs and whether each is
heavy here, so the engineer can see what ob learned. `ob usage forget <pattern>` removes one.

### Heavy, on this machine

A pattern is heavy on this machine when any of its peaks exceeds the machine's total divided by the most
sessions allowed (HELLO-R59): cores (`os.availableParallelism()`), memory (`os.totalmem()`), and disk
throughput. Disk throughput has no system call, so ob takes 150 MB/s for a spinning disk and 500 MB/s
otherwise, from `/sys/block/<disk>/queue/rotational` of the disk holding the state folder; elsewhere 500.

The most sessions allowed is a machine setting, `max_sessions` in `<OB_STATE_HOME>/machine.json`, default
16, set with `ob usage set max-sessions <n>`. It only sets the threshold: ob never stops a session from
starting (GH-69-D10). On this machine (12 cores, 14 GB, a spinning disk) a command is heavy above 0.75
cores, 0.9 GB or 9.4 MB/s.

### The nudge hook

The same PreToolUse hook on Bash, before starting the watcher, guides (HELLO-R56, HELLO-R57):

- It does nothing unless the project's `heavy.place` is `pixie` and `OB_REMOTE_ENV` isn't set.
- It does nothing when the command's pattern isn't heavy here. A command that holds a heavy pattern's
  parts in order counts too, so `pnpm install && pnpm test && git status` is caught by `pnpm install &&
  pnpm test`.
- Otherwise, the first time in the session for that pattern, it refuses the call, naming the pattern, its
  peak, the threshold, the engineer's choice of the remote environment and the unit's `check-<unit>` and
  `run-<unit>` skills, and saying that the same command again runs it here. The second time it lets the
  call through, with the same words as context, as the send guard does.

A refused call isn't measured, and inside the remote environment the hook neither nudges nor measures. A command that runs in the environment, such as `pixie-env exec …`, is
measured too, and stays light, since its work happens elsewhere.

## What it doesn't do

- It caps nothing: no waits, no session limit.
- A command never measured is never refused: the first run of a new heavy command goes through and teaches
  ob.
- Commands from a session that isn't in an ob project, and from ob's own nested sessions, aren't measured.
- A secret passed as a plain lowercase word, such as `mysql -p hunter`, would be kept as the pattern's
  second word. Tokens ob's redaction knows, long words, words with 4 or more digits in a row, quoted text,
  paths and every flag's value are never kept.
