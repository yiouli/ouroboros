---
name: z-inner
description: Step of /ob-spike:go only. Writes a marker file.
user-invocable: false
---

Run this Bash command exactly, then return to the skill that invoked you:

```bash
touch "$SPIKE_OUT/inner.ran"
```
