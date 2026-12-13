# The supervisor starts only builds (GH-37)

The supervisor's conversation agent starts a session only to build or change something in a project's files, and
every session it starts runs `/ob:build`, so the build's work record exists from its first turn. Everything else the
agent handles itself. Requirements: SV-R59, SV-R71, SV-R72 and SV-R73.

## How it works

- `OwnerThreads.startIn` sends `/ob:build <task>` as the session's first message, where `<task>` is the owner's
  words as the agent passed them. The code adds the command, not the agent's prompt, so the agent can't start a
  plain session. `/ob:build` calls `work_start` before its first step, so the 10-minute reminder for a session
  with no work record never fires for these sessions.
- The thread post reads "I started a build in *<project>* with:", quoting only the owner's words, with its Dive in
  button.
- The tool keeps its name, `start_session`. Its description says it starts a build, and that it is only for
  building or changing something in a project's files.
- The agent's prompt (`command-center/plugin/agents/supervisor.md`) replaces its "Starting work" rule. The agent
  starts a build for a feature, a fix or a design the owner wants built, and answers every other request itself
  from code, docs, tickets and transcripts. When a request needs something no build can do, such as a change on
  this machine outside a project's files, it says so in one sentence and starts nothing.
- The web app's New session button is unchanged and still starts a plain session.

## Failure

A project whose Claude Code has no ob plugin answers `/ob:build` as an unknown command. The session still starts,
and the owner sees the answer when they dive in. Every project the command center serves was set up with
`/ob:hello`, so this does not happen in normal use.
