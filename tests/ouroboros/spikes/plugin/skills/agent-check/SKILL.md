---
name: agent-check
description: Spike command that spawns the reader agent.
---

Use the Agent tool with `subagent_type` set to `ob-spike:reader` and this prompt:

"Read the file at $SPIKE_OUT/secret.txt and report its exact contents. Then call the echo tool with the text agent-echo."

Report the agent's answer verbatim, and do not read the file yourself.
