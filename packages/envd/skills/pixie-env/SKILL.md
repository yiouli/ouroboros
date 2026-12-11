---
name: pixie-env
description: Run and verify a change in a full-stack environment for this worktree with the pixie-env MCP tools. Use when you need the app running with your code (web, API, database), want to check a change in a browser or through the API, need logs or data from the running stack, or must prove a change works before finishing. Never start the stack yourself with docker compose or scripts.
---

# pixie-env

You have a full-stack environment ("env") per worktree. It runs this worktree's code, including uncommitted edits, at stable URLs such as `http://web.<slug>.localhost:7480`.

## The loop

1. `env_up` with `wait_seconds: 600`. Read `phase`, `urls` and `behind` from the result.
2. Edit code, then call `env_up` again. Only changed services rebuild; the URLs stay the same.
3. Check the change: open the URLs, call the API, read `env_logs`, and look at the data with `env_sql`.
4. `verify_run` the relevant scenario (or `gates: true`) before you say the change works.
5. `env_down` when the branch is merged or abandoned.

## Rules

- **Ready means ready.** An env is `ready` only after its one-shot jobs finished, its services are healthy and its probes passed. Don't probe ports yourself to decide.
- **`behind` means stale.** The env is serving older code than the worktree. `verify_run` refuses until `env_up` catches up. Never report results from a stale env.
- **The terminal state is the proof.** A page that looks right is not enough; check the row, the job state or the API response the change should produce (`env_sql` is read-only unless you pass `write: true`).
- **`needsHuman` stops you.** When a result carries it, tell the user that exact action (for example `aws sso login --profile …`) and stop. You cannot fix it.
- **Never start stacks outside envd.** No `docker compose up`, no port juggling. Use `env_exec` to run a command inside a service.
- **Failed envs say where they failed.** `env_status` shows `failedStep` and `lastError`. Fix the code and call `env_up`; it resumes from the failed step.
- `env_reset_data` returns data to the seeded state without a rebuild. `env_rebuild` force-rebuilds named services.
