---
name: go
description: Spike command that exercises a skill-to-skill call and a skill-scoped hook.
hooks:
  PreToolUse:
    - matcher: Bash
      hooks:
        - type: command
          command: '"${CLAUDE_PLUGIN_ROOT}/bin/mark.sh" pretool'
---

Do exactly these steps, then stop.

1. Invoke the skill `ob-spike:z-inner` with the Skill tool, and follow its instructions.
2. Run the Bash command `echo go-done`.
