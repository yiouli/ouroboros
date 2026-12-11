# forks pool: worker survives a killed vitest process while a test runs a synchronous loop

When the main vitest process dies (SIGKILL, a closed terminal, a cancelled CI step) while a test in a `forks` worker is stuck in a synchronous loop, the worker keeps running indefinitely. It only notices the dead parent on its next IPC send, which a blocked event loop never reaches, and `testTimeout` can't fire either. Found one such worker that had been running at 100% CPU for 3.5 h.

Seen on vitest 5.0.5. On `main` ([`f21f224ba`](https://github.com/vitest-dev/vitest/commit/f21f224ba)), [`init-forks.ts`](https://github.com/vitest-dev/vitest/blob/main/packages/vitest/src/runtime/workers/init-forks.ts) still exits only from `onError` on `ERR_IPC_CHANNEL_CLOSED` / `EPIPE`, i.e. after a failed send. A `disconnect` listener wouldn't help either, since the main thread's event loop is blocked.

### Reproduction

```ts
// loop.test.ts
import { test } from 'vitest'
test(`spins`, () => { while (true) {} })
```

1. `vitest run loop.test.ts` (default `pool: 'forks'`)
2. `kill -9 <vitest main pid>`
3. `ps -o pid,ppid,etime,%cpu,command | grep vitest`: the fork is still running, reparented to PID 1

Expected: the fork exits when its parent dies.

### Workaround

A `node:worker_threads` thread in a setup file polls `process.ppid` and SIGKILLs the process when it changes:

```ts
import { Worker } from 'node:worker_threads'
if (process.send) {
  const watchdog = `const ppid = process.ppid
setInterval(() => process.ppid !== ppid && process.kill(process.pid, 'SIGKILL'), 1000)`
  new Worker(watchdog, { eval: true }).unref()
}
```

Something like this could live in the forks child itself.

## Comments

### AriPerkkio (2026-11-08)

If you want to run test code that blocks main thread completely and blocks Vitest's test runner's handlers, while killing main process with `SIGKILL`, you should (currently) use `pool: 'threads'`.

I'm not sure if we want to add an extra worker thread just for the sake of this edge case. 🤷

### AriPerkkio (2026-11-09)

Maybe we could spawn a single child process watchdog from the main Vitest process that handles all this. Not a worker thread per test runner child process like proposed in the report.

And also add the `process.on('disconnect', ...` handler on forks runtimes just in case.

### janosh (2026-11-09)

agreed, a single watchdog process is the better approach, cheaper than a thread per fork. ppid polling also breaks on windows since it never reparents orphans.

+1 on `process.on('disconnect')` too. won't help a worker stuck in a sync loop but idle/async orphans exit right away instead of on their next failed send. `PR_SET_PDEATHSIG`/job objects/pidfds would be cleaner but need native code so this seems like the right tradeoff. would the plan be roughly this?

* detect main dying via the watchdog's ipc `disconnect` (or stdin EOF), not polling. instant + works on windows
* ignore SIGINT/SIGTERM/SIGHUP in the watchdog. ctrl-c hits the whole process group so otherwise it dies with vitest right when it's needed
* SIGKILL the workers, a worker stuck in a sync loop can't run a JS signal handler
* register fork PIDs on spawn, drop them on `exit`, only kill registered ones to keep the PID reuse window small
* only spawn it for `pool: 'forks'`
