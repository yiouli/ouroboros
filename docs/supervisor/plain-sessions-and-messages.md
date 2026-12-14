# The supervisor starts plain sessions too, and sends sessions messages

This revises two earlier designs. `builds-only.md` (GH-37) let the supervisor's conversation agent start only
`/ob:build` sessions. `owner-replies.md` took away `send_to_session`, leaving the agent only its own question
(`ask_session`). In the owner's Slack DM that left the agent unable to start a session to run `slack login` and
hand back the ticket command, and unable to give a running build the context the owner wanted it to have. The
owner asked for both back, with one guard: build work never starts as a plain session.

## Starting work

- `start_session { project, kind, task }`. `kind` is required, `build` or `session`; the call is refused without
  it, so the agent decides every time.
  - `build`: the first message is `/ob:build <task>`, as before. The thread says "I started a build in ...".
  - `session`: the first message is the task alone. The thread says "I started a session in ...".
- The code still adds `/ob:build`, so a build can't skip the process. What the agent decides is only the kind.
- The agent's prompt (`command-center/plugin/agents/supervisor.md`) gives the rule:
  - `build` for any work that changes a project's files: a feature, a fix, a refactor, a design to build, a
    change to code, tests, docs or config. Never a build as a plain session.
  - `session` only for work that clearly changes no project's files: an investigation that needs running things,
    or an operation on this machine, such as a login or a restart.
  - Unsure (the work could change a project's files but may not): `ask_choice` with "Start a build (/ob:build)"
    and "Start a plain session", and nothing starts until the owner picks.
  - A question the agent can answer by reading stays the agent's own; it starts no session for it.
- The agent itself stays read-only; an operation on the machine goes to a plain session.

## Telling a session something

- `send_to_session { work, message }` is back, beside `ask_session`. The agent writes the message: the owner's
  instruction, answer or extra information, every fact, name and link kept, with context from the conversation
  the session needs.
- `OwnerThreads.tellSession` delivers it the way every supervisor message reaches a session (`deliver`, SV-R66),
  opening with "From the command center's supervisor, for the owner:", so the session and its dive show it as the
  supervisor's. The thread says "Delivered to the session working on ..." or why it couldn't.
- A reply the owner writes in a build's thread still goes to the session as their own words, through the reply
  router; `send_to_session` is for what the owner asks the agent to pass on.

## Proof

`tests/command-center/supervisor-agent-eval/run.mjs` runs the real agent. New and changed cases: clear builds
(`start-named`, `start-ask`, `build-unworded`) must start with `/ob:build`; `plain-operation` and
`plain-investigation` must start a plain session; `unsure-asks` must ask first and start a build after the pick;
`pass-on`, `summary-pick` and `more-info` must deliver one supervisor message holding the owner's facts.
