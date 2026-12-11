/**
 * `pixie-env lock NAME [--wait SECONDS] -- CMD...`: runs CMD once this run holds the turn on the project's lock NAME,
 * renews the turn while CMD runs, and gives it back when CMD ends, also on SIGTERM or SIGINT. Where the project's
 * environments are hosted, every machine signed in to the account takes turns; on local Docker, this machine's runs.
 */
import { LOCK_RENEW_MS, type LockTurn } from "./protocol/control.js";

export const LOCK_POLL_MS = 2_000;
/** The exit code when the wait ends without the turn (EX_TEMPFAIL). */
export const LOCK_TIMEOUT_CODE = 75;

export interface LockDeps {
  /** Asks for the turn, or renews it. */
  ask(): Promise<LockTurn>;
  release(): Promise<void>;
  /** Starts CMD with this process's terminal; `done` resolves with its exit code. */
  spawn(argv: string[]): { done: Promise<number>; kill(signal: NodeJS.Signals): void };
  /** Registers a handler for SIGTERM and SIGINT; returns an unregister function. */
  onSignal(handler: (signal: NodeJS.Signals) => void): () => void;
  /** Calls `fn` every `ms` until the returned function is called. */
  every(ms: number, fn: () => void): () => void;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(msg: string): void;
}

export async function runLocked(d: LockDeps, o: { name: string; argv: string[]; waitMs: number }): Promise<number> {
  let stopped: NodeJS.Signals | undefined;
  let child: ReturnType<LockDeps["spawn"]> | undefined;
  const unregister = d.onSignal((sig) => {
    stopped = sig;
    child?.kill(sig);
  });
  const held = (t: LockTurn) => (t.holder ? `held by ${t.holder.machine} for ${Math.round((d.now() - t.holder.since) / 1000)}s` : "free");
  try {
    const deadline = d.now() + o.waitMs;
    let turn = await d.ask();
    if (!turn.held) d.log(`lock ${o.name}: waiting for the turn, ${held(turn)}, ${turn.ahead} ahead of this run`);
    while (!turn.held) {
      if (stopped) return stopped === "SIGINT" ? 130 : 143;
      if (d.now() >= deadline) {
        d.log(`lock ${o.name}: no turn after ${Math.round(o.waitMs / 1000)}s, ${held(turn)}`);
        return LOCK_TIMEOUT_CODE;
      }
      await d.sleep(LOCK_POLL_MS);
      turn = await d.ask();
    }
    d.log(`lock ${o.name}: this run has the turn`);
    const running = d.spawn(o.argv);
    child = running;
    // A renewal that fails is tried again at the next one; a turn found lost stops CMD, since another run has it now.
    const stopRenewing = d.every(LOCK_RENEW_MS, () => {
      d.ask().then((t) => {
        if (t.held) return;
        d.log(`lock ${o.name}: this run lost the turn, ${held(t)}; stopping the command`);
        running.kill("SIGTERM");
      }, () => {});
    });
    try {
      return await running.done;
    } finally {
      stopRenewing();
    }
  } finally {
    unregister();
    await d.release().catch((e: Error) => d.log(`lock ${o.name}: could not give the turn back (${e.message}); it ends on its own within 30s`));
  }
}
