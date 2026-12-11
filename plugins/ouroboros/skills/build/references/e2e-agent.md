# Testing an agent, a plugin or a skill like a real user

A user of an agent gives it a task in their own words and watches what it does. The test that does this is
an eval: it runs the real agent on a task and grades what the agent said and did. An eval is not a check:
it runs the unit, so it runs where the unit runs.

- Run the agent for real, as `run-<unit>` says: a real session with the plugin, skill or prompt loaded and
  a real model, in the place that skill names. Never run evals on this machine when the project runs the
  unit elsewhere.
- Use the project's own eval runner when it has one. `run-<unit>` or the repo's contributing notes say how
  to start it and where its results land.
- Give the agent the task the way a user would phrase it, on a fixture that looks like a real project,
  with nothing that hints at the answer.
- Grade what the user would see: what the agent said, the files it changed, the commands it ran. Decide
  the pass and fail conditions before the run.
- See the eval fail without the change. An eval that also passes on the old text shows nothing about the
  change; say so in the proof when you can't make it fail.
- One sample tells you little. Run enough samples to tell a change from luck, and report the count, such
  as "3 of 3 sessions asked the question before writing code".
- In the Proof section, show a table of the tasks given and what the agent said or did, one row each, with the
  pass count of each scenario and of the eval run without the change.
