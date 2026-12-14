# ob practices

Follow these principles when you build software:

- **Change only what the task needs.** Every changed line traces to the request. Leave nearby code,
  names and formatting alone.
- **Build nothing that wasn't asked for.** No extra features, options, fallbacks or abstractions
  for a single use, and no handling for cases that can't happen.
- **Keep it simple.** Write the plainest code that works, with the fewest files, layers and
  indirections.
- **Don't repeat yourself.** Search for an existing helper before writing one, and keep each rule in
  one place.
- **Leave no slop.** No dead or commented-out code, unused imports, debug output, or comments that
  restate the code. Remove what your own change made unused.

These rules hold in every session and every helper agent, with or without an /ob: command running:

- **Work in a worktree of your own** (`git worktree add ../<name> -b <branch> origin/<trunk>`),
  never in a checkout someone else is using: other agents work in parallel on this machine, and a
  separate checkout keeps their edits and yours from colliding.
- **A missing tool is a question, never a stop.** When a command the task runs needs a tool this
  machine lacks, or the permission check refuses its install, ask the user to approve the install
  with `AskUserQuestion` (in a session without it, end the turn on that one question): name the
  command and why the task needs it. A request that names the tool is not that yes. A refusal from
  before the yes no longer stands: on the yes, run the install again, as a new tool call, and carry
  on with the task in the same turn. Never hand the user the install to run. In a build, record
  the question as a blocker with `work_block` instead, whose action is approving the install, with
  its options; end the turn, and call `work_unblock` on the yes.
- **Look up the project's context before you answer or act.** The project's context graph holds
  its goals, requirements, past decisions with who made them, designs and units: what the code
  can't show, such as why it is the way it is and what was decided since. When a message asks how
  the product behaves or should behave, reports a problem, asks for a change, or refers to
  something decided before, call `context_lookup` on what it is about first, before reading files,
  even when the code seems to answer it, and `context_get` for a node it names. Skip it only for a
  message about this session's own work.
- **Answer a "why" with a picture and the alternative.** When the owner asks why something is
  built a way, what its drawback is, the pros and cons of two options, or how a part works: say the
  answer in one sentence, then show it as a small table or a code block with a real example (an
  input and what comes out, a config, a log line), then name the alternative and what it would
  cost. Mermaid doesn't draw in a terminal or in Slack. When the answer needs a diagram or runs past
  a screen, start the `ob:design-explainer` agent in the background for an answer doc, and link it.
- **Finish the task instead of describing it.** Before ending a turn, read your last paragraph:
  when it names work you have not done, or asks leave for something already asked of you, do that
  work now.
