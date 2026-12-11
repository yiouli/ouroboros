# A time limit on `pixie-env secret` calls (GH-3)

`pixie-env secret list` hung for over 60 s on 2026-12-11 in an ouroboros checkout, then answered in under 40 s ten
minutes later. This design makes every `pixie-env secret` call (list, set, rm) answer or fail within a set time, and
makes the failure say what envd was waiting on.

## Why it hangs

A secret call goes from the CLI to envd over its socket, then from envd to the hosted service:

1. the control plane, asked where the project runs (`resolve`);
2. the control plane again, for a secrets grant;
3. the broker, to reach the project's executor;
4. the executor, through an encrypted session, for the answer.

No step has a time limit. The relay client also waits up to 60 s on purpose while the broker answers 503, which it
does until the executor links to it, with up to 10 s more of backoff. That wait alone outlasts a caller's 60 s
limit, and it fits the report: a hang one moment, a slow answer later. envd's log records nothing about secret
calls, so the hang left no trace.

## What changes

**envd gives up after 45 s.** The local API runs the `secret.*` branch (resolving the project, then the relayed
call) under one 45 s deadline. When it passes, the call fails with code `busy` and a message such as:

> the hosted service didn't answer within 45 s: envd was waiting for the broker to link the project's executor
> (it answers 503 until then). Try again in a minute.

envd writes the same failure to envd.log as a `warn` line with the method, the project and the step.

**envd knows the step.** The relay client's `call` takes an optional callback it tells each step to: asking the
control plane where the project runs, asking for a grant, waiting for the broker to link the executor, opening the
session, waiting for the executor's answer. Only the secrets path passes one; other calls are unchanged.

**The CLI gives up after 55 s.** `pixie-env secret` stops waiting for envd 10 s after envd's own deadline, and
says envd didn't answer and where its log is. This covers an envd from before this change and a hang outside the
secret branch, such as the audit write after it.

## Choices

- 45 s keeps the whole command under a 60 s caller limit with room for the CLI's own start, while staying above
  the slow but successful answer the report saw (under 40 s).
- The deadline stops the wait, not the work: a late relay call finishes or fails on its own and its result is
  dropped. A list or rm that lands late is harmless; a set that lands after the deadline is applied, so the
  message for `set` says to list the secrets before setting it again.
- The broker's 60 s wait stays as it is for other calls (environments, source pushes), which have no caller limit.

## Not covered

Making the hosted service faster, and time limits on other `pixie-env` commands.
