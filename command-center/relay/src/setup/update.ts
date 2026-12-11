import { existsSync, lstatSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { defaultStateDir } from "../config.js";
import type { SetupContext } from "./context.js";
import { SetupFailure } from "./result.js";
import { removeService } from "./service.js";
import { serviceStatus, viewerAnswers, viewerUrl, type ServiceStatus } from "./verify.js";
import { autoEnabled, isBusy, lastAttempt, readAutoUpdateRecord, takeUpdateLock, type Waited, writeAutoUpdateRecord } from "./autoUpdate.js";
import { copyProblem, dropOffer, readOffers } from "./offers.js";
import { buildId, lastLine, version, type VersionResult, type VersionState } from "./version.js";

export interface UpdateStep {
  name: "check" | "remove_service" | "install_service" | "wait" | "switch" | "restore";
  ok: boolean;
  /** The step's output, cut to its last 400 characters. */
  detail?: string;
}

export type UpdateResult =
  | { updated: false; state: "current" }
  /** The automatic mode didn't update, and why (design §7.7); `state` is null when it didn't check. */
  | { updated: false; state: VersionState | null; waited: Waited }
  | { updated: true; from: string | null; to: string | null; slack_connected: boolean; viewer?: { url: string; ok: boolean }; steps: UpdateStep[] };

const STEP_TIMEOUT_MS = 15 * 60_000;
const WAIT_MS = 90_000;
const POLL_MS = 2000;
const ENTRY = ["command-center", "relay", "dist", "bin", "command-center.js"];
/** A folder of the install root that holds a build: a GitHub release named by its commit, or a plugin copy named by its version. */
const BUILD_DIR = /^([0-9a-f]{40}|[0-9a-f]{16}-[0-9a-f]{8})$/;

/** A step that failed: its name, and its last line of output for the message. */
class StepFailed extends Error {
  constructor(
    readonly step: UpdateStep["name"],
    readonly lastLine: string,
  ) {
    super(`${step} failed: ${lastLine}`);
  }
}

/** `<state dir>/install/`: one folder per copy, and `current` linking to one of them (design §7.5). */
export const installRoot = (ctx: Pick<SetupContext, "stateDir">) => join(ctx.stateDir, "install");

type UpdateDeps = {
  version?: () => Promise<VersionResult>;
  status?: (configPath: string) => Promise<ServiceStatus | undefined>;
  removeService?: (ctx: SetupContext) => Promise<unknown>;
};

/**
 * `command-center setup update` (design §7.5): checks the newest offered copy while the service keeps
 * running, then moves the service onto it and points `current` at it. A failure before the service
 * stops changes nothing; one after it puts the service back on the install this command runs from.
 */
export async function update(ctx: SetupContext, deps: UpdateDeps = {}, opts: { auto?: boolean } = {}): Promise<UpdateResult> {
  // Removing the service ends the session it runs, and this command with it (§13.3 names the variable).
  if (ctx.env.CC_SESSION_TOKEN) {
    throw new SetupFailure("update_blocked", "the update stops the service this session runs in: run it from Claude Code in a terminal", { reason: "inside_service" });
  }
  const unlock = takeUpdateLock(ctx.stateDir, ctx.now);
  try {
    return opts.auto ? await automatic(ctx, deps) : await recorded(ctx, deps, await (deps.version ?? (() => version(ctx)))(), null);
  } finally {
    unlock();
  }
}

/** The updater's run (design §7.7): every reason to wait is checked before the service is touched. */
async function automatic(ctx: SetupContext, deps: UpdateDeps): Promise<UpdateResult> {
  const status = deps.status ?? serviceStatus;
  const wait = (waited: Waited, state: VersionState | null, v: VersionResult | null, message?: string): UpdateResult => {
    writeAutoUpdateRecord(ctx.stateDir, {
      at: new Date(ctx.now()).toISOString(),
      outcome: "waited",
      waited,
      from: v?.running?.id ?? v?.installed?.id ?? null,
      to: v?.newest?.version ?? null,
      ...(message ? { message } : {}),
    });
    return { updated: false, state, waited };
  };
  if (!autoEnabled(ctx.configPath)) return wait("off", null, null);
  const v = await (deps.version ?? (() => version(ctx)))();
  if (v.state === "current" || v.state === "blocked") return wait("current", v.state, v);
  const installed = v.installed?.id ?? null;
  if (v.state === "restart_needed" || (v.running !== null && (v.running.id === null || v.running.id !== installed))) return wait("other_build", v.state, v);
  const last = lastAttempt(readAutoUpdateRecord(ctx.stateDir));
  if (last && last.to === v.newest?.version && (last.outcome === "failed" || last.outcome === "stopped")) return wait("failed_before", v.state, v);
  if (v.running === null) return wait("stopped", v.state, v);
  const quietNow = async () => {
    const s = await status(ctx.configPath);
    return s !== undefined && !isBusy(s);
  };
  if (!(await quietNow())) return wait("busy", v.state, v);
  return recorded(ctx, deps, v, async () => {
    if (await quietNow()) return null;
    return wait("busy", v.state, v);
  });
}

/**
 * Runs the update and records it: a success always, and a failure when the updater ran it, so the
 * updater skips that version (design §7.7).
 */
async function recorded(ctx: SetupContext, deps: UpdateDeps, v: VersionResult, beforeStop: (() => Promise<UpdateResult | null>) | null): Promise<UpdateResult> {
  try {
    const r = await run(ctx, deps, v, beforeStop);
    if (r.updated) writeAutoUpdateRecord(ctx.stateDir, { at: new Date(ctx.now()).toISOString(), outcome: "updated", from: r.from, to: r.to });
    return r;
  } catch (err) {
    if (beforeStop !== null && err instanceof SetupFailure && err.code === "update_failed") {
      const d = err.details as { failed_step?: string; from?: string | null; to?: string | null; rolled_back?: boolean };
      writeAutoUpdateRecord(ctx.stateDir, {
        at: new Date(ctx.now()).toISOString(),
        // A failed switch leaves the service on the new build, not stopped (§7.5 step 7).
        outcome: d.rolled_back === false && d.failed_step !== "switch" ? "stopped" : "failed",
        from: d.from ?? null,
        to: d.to ?? null,
        ...(d.failed_step ? { failed_step: d.failed_step } : {}),
        message: err.message,
      });
    }
    throw err;
  }
}

async function run(ctx: SetupContext, deps: UpdateDeps, v: VersionResult, beforeStop: (() => Promise<UpdateResult | null>) | null): Promise<UpdateResult> {
  if (v.state === "current") return { updated: false, state: "current" };
  if (v.state === "blocked") throw new SetupFailure("update_blocked", `the command center can't be updated here: ${v.reason}`, { reason: v.reason });

  const status = deps.status ?? serviceStatus;
  const offered = v.state === "update_available" ? v.newest : null;
  if (v.state === "update_available" && (!offered || !v.platform)) throw new SetupFailure("command_failed", "the version check offered an update without a copy");
  const from = v.running ? v.running.id : (v.installed?.id ?? null);
  const to = offered ? offered.version : (v.installed?.id ?? null);
  const root = installRoot(ctx);
  const steps: UpdateStep[] = [];
  const record = (name: UpdateStep["name"], ok: boolean, out = "") => {
    const detail = out.trim().slice(-400);
    steps.push({ name, ok, ...(detail ? { detail } : {}) });
  };
  const short = (id: string | null) => id ?? "an unstamped build";

  // Resolved now: `ctx.install` may be `current` itself, which the switch moves.
  const runningInstall = realPath(ctx.install);

  // 3. Check the offered copy beside the running one; the service hasn't stopped, so a failure changes nothing.
  let next = ctx.install;
  if (offered) {
    const target = join(root, offered.version);
    const problem = existsSync(target) ? copyProblem(target, offered.version, v.platform!) : `${target} is missing`;
    record("check", problem === null, problem ?? target);
    if (problem) {
      rmSync(target, { recursive: true, force: true });
      dropOffer(ctx.stateDir, offered.version);
      const left = v.running ? `the service still runs ${short(from)}` : "the service was stopped and is left so";
      throw new SetupFailure("update_failed", `check failed (${problem}); the copy was deleted, nothing else changed, and ${left}`, { failed_step: "check", from, to, rolled_back: true, steps });
    }
    next = target;
  }

  // The automatic mode asks again: a turn may have started meanwhile (§7.7).
  if (beforeStop !== null) {
    const waited = await beforeStop();
    if (waited !== null) return waited;
  }

  const stateArgs = ctx.stateDir === defaultStateDir(ctx.env) ? [] : ["--state-dir", ctx.stateDir];
  const installThrough = async (install: string, name: "install_service" | "restore") => {
    // The new build's install leaves the updater's own units running: one may be running this update (§7.7).
    const r = await ctx.exec(process.execPath, [join(install, ...ENTRY), "setup", "service", "install", "--json", ...stateArgs], {
      timeoutMs: STEP_TIMEOUT_MS,
      env: { ...ctx.env, PIXIE_CC_UPDATING: "1" },
    });
    const out = `${r.stdout}\n${r.stderr}`;
    record(name, r.code === 0, out);
    if (r.code !== 0) throw new StepFailed(name, lastLine(out) || `exit ${r.code}`);
  };
  const waitFor = async (id: string | null, name: "wait" | "restore") => {
    const deadline = ctx.now() + WAIT_MS;
    for (;;) {
      const s = await status(ctx.configPath);
      if (s && buildId(s.build) === id) {
        record(name, true, `answering on ${short(id)}`);
        return s;
      }
      if (ctx.now() >= deadline) {
        const why = `the service didn't answer on ${short(id)} within ${WAIT_MS / 1000} seconds`;
        record(name, false, why);
        throw new StepFailed(name, why);
      }
      await ctx.sleep(POLL_MS);
    }
  };

  // 4–6. Move the service onto the new build; on a failure, put it back on this command's install.
  await (deps.removeService ?? ((c: SetupContext) => removeService(c)))(ctx);
  record("remove_service", true);
  let last: ServiceStatus;
  try {
    await installThrough(next, "install_service");
    last = await waitFor(to, "wait");
  } catch (err) {
    if (!(err instanceof StepFailed)) throw err;
    let rolledBack = false;
    try {
      await installThrough(ctx.install, "restore");
      await waitFor(from, "restore");
      rolledBack = true;
    } catch {
      rolledBack = false;
    }
    const message = rolledBack
      ? `${err.step} failed (${err.lastLine}); the service runs ${short(from)} again`
      : `${err.step} failed (${err.lastLine}), and putting the service back failed too: the service is stopped, and \`command-center setup service install\` starts it`;
    throw new SetupFailure("update_failed", message, { failed_step: err.step, from, to, rolled_back: rolledBack, steps });
  }

  // 7. Point `current` at the new copy and drop the copies nothing runs, with their offers.
  if (offered) {
    try {
      const link = join(root, "current");
      const tmp = join(root, "current.next");
      rmSync(tmp, { force: true });
      symlinkSync(offered.version, tmp);
      renameSync(tmp, link);
      const pruned = prune(root, offered.version, runningInstall);
      for (const o of readOffers(ctx.stateDir)) if (!existsSync(join(root, o.version))) dropOffer(ctx.stateDir, o.version);
      record("switch", true, `current -> ${offered.version}${pruned.length ? `; removed ${pruned.join(", ")}` : ""}`);
    } catch (err) {
      record("switch", false, String(err));
      throw new SetupFailure(
        "update_failed",
        `switch failed (${String(err)}): the service runs ${short(to)} from ${next}, but ${join(root, "current")} still points at the previous build`,
        { failed_step: "switch", from, to, rolled_back: false, steps },
      );
    }
  }

  const url = viewerUrl(ctx.configPath);
  return {
    updated: true,
    from,
    to,
    slack_connected: !!last.connected,
    ...(url ? { viewer: { url, ok: await viewerAnswers(url) } } : {}),
    steps,
  };
}

/**
 * Deletes every build folder in the install root but `keep` and `running` (a real path). Only real
 * folders named by a commit or a copy's version, directly in the root, are candidates, so nothing
 * outside it, such as Claude Code's plugin folder or a checkout, is touched.
 */
function prune(root: string, keep: string, running: string | null): string[] {
  const removed: string[] = [];
  for (const name of readdirSync(root)) {
    if (name === keep || !BUILD_DIR.test(name)) continue;
    const dir = join(root, name);
    if (!lstatSync(dir).isDirectory()) continue;
    if (running !== null && realpathSync(dir) === running) continue;
    rmSync(dir, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

function realPath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}
