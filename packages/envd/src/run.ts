/**
 * `pixie-env run` (design §12.1, F9): scheduled suites such as nightly e2e. Brings an env up and
 * waits, resets data, runs the command with ENV_URL_* set, collects evidence, and
 * in a `finally` destroys (with --ephemeral) or sleeps the env, including on SIGTERM.
 */
import type { Method, Params } from "./protocol/ipc.js";
import type { EnvStatus } from "./protocol/types.js";

export interface RunOptions {
  /** Where the suite's code is: a worktree, or the project's repo when `ref` is given. */
  worktree: string;
  name: string;
  /** Run against this commit, in a temporary detached worktree. */
  ref?: string;
  ephemeral: boolean;
  argv: string[];
  waitSeconds?: number;
  resetData?: boolean;
  report?: boolean;
}

export interface RunDeps {
  call<M extends Method>(method: M, params: Params[M]): Promise<unknown>;
  /** Runs the suite command, streaming its output; resolves with its exit code. */
  spawn(argv: string[], env: Record<string, string>, cwd: string, signal: AbortSignal): Promise<{ code: number; output: string }>;
  git(args: string[], cwd: string): Promise<string>;
  /** Registers a handler for SIGTERM and SIGINT; returns an unregister function. */
  onSignal(handler: (signal: string) => void): () => void;
  writeEvidence(runId: string, files: Record<string, string>): Promise<string>;
  reportStatus?(worktree: string, sha: string, context: string, state: "success" | "failure" | "error", description: string): Promise<string | undefined>;
  log(msg: string): void;
  now(): number;
  tmpdir(): Promise<string>;
}

export interface RunResult { code: number; phase: string; bundlePath?: string; status?: string; interrupted?: string }

export async function runSuite(deps: RunDeps, o: RunOptions): Promise<RunResult> {
  const abort = new AbortController();
  let interrupted: string | undefined;
  const unregister = deps.onSignal((sig) => {
    interrupted = sig;
    deps.log(`${sig}: stopping the suite and cleaning up`);
    abort.abort(new Error(sig));
  });
  let worktree = o.worktree;
  let tempWorktree: string | undefined;
  let envId: string | undefined;
  const result: RunResult = { code: 1, phase: "" };
  const runId = `run_${o.name}_${new Date(deps.now()).toISOString().replace(/[-:.]/g, "").slice(0, 15)}`;
  const started = deps.now();
  try {
    if (o.ref) {
      tempWorktree = `${await deps.tmpdir()}/${o.name}`;
      await deps.git(["worktree", "add", "--detach", tempWorktree, o.ref], o.worktree);
      worktree = tempWorktree;
    }
    deps.log(`bringing up ${o.name}…`);
    let st = (await deps.call("env.up", { worktree, name: o.name, waitSeconds: Math.min(o.waitSeconds ?? 600, 600) })) as EnvStatus;
    envId = st.id;
    const deadline = deps.now() + (o.waitSeconds ?? 3600) * 1000;
    while (st.phase !== "ready" && st.phase !== "failed" && deps.now() < deadline && !abort.signal.aborted) {
      st = (await deps.call("env.wait", { env: st.id, until: "ready", timeoutSeconds: 600 })) as EnvStatus;
    }
    if (abort.signal.aborted) throw abort.signal.reason;
    if (st.phase !== "ready") {
      result.code = 3;
      deps.log(`env ${st.slug} is ${st.phase}${st.lastError ? `: ${st.lastError.message}` : ""}${st.needsHuman ? `\nneeds a person: ${st.needsHuman}` : ""}`);
      return result;
    }
    if (o.resetData !== false) await deps.call("env.resetData", { env: st.id });
    const env: Record<string, string> = { PIXIE_ENV_ID: st.id, PIXIE_ENV_SLUG: st.slug };
    for (const [route, url] of Object.entries(st.urls)) env[`ENV_URL_${route.replace(/-/g, "_")}`] = url;
    deps.log(`running: ${o.argv.join(" ")}`);
    const out = await deps.spawn(o.argv, env, worktree, abort.signal);
    result.code = interrupted ? 143 : out.code;
    const finished = deps.now();
    const logs = (await deps.call("env.logs", { env: st.id, since: started - 5_000, tail: 2000 }).catch(() => ({ lines: [] }))) as { lines: { at: number; service: string; line: string }[] };
    const headSha = (await deps.git(["rev-parse", "HEAD"], worktree)).trim();
    const dirty = (await deps.git(["status", "--porcelain"], worktree)).trim() !== "";
    const verdict = result.code === 0 ? "pass" : "fail";
    const manifest = {
      schema: 1, runId, env: { id: st.id, slug: st.slug, project: st.project, runtime: st.runtime },
      fingerprint: { headSha, treeId: st.servedTreeId ?? "", dirty, specDigest: "", images: {}, data: {} },
      scenarios: [{ name: o.name, gate: false, verdict, attempts: [{ verdict, ...(verdict === "fail" ? { failedAssertion: `${o.argv.join(" ")} exited ${result.code}` } : {}),
        startedAt: started, durationMs: finished - started, artifacts: [`${o.name}/attempt-1/stdout.txt`] }] }],
      verdict, startedAt: started, finishedAt: finished,
    };
    const files: Record<string, string> = { "manifest.json": JSON.stringify(manifest, null, 2) + "\n", [`${o.name}/attempt-1/stdout.txt`]: out.output };
    for (const l of logs.lines) files[`logs/${l.service}.log`] = (files[`logs/${l.service}.log`] ?? "") + `${new Date(l.at).toISOString()} ${l.line}\n`;
    result.bundlePath = await deps.writeEvidence(runId, files);
    if (o.report !== false && deps.reportStatus && !dirty && headSha) {
      result.status = await deps.reportStatus(worktree, headSha, `pixie-env/run-${o.name}`, verdict === "pass" ? "success" : "failure",
        `${o.name}: ${verdict}${verdict === "fail" ? ` (exit ${result.code})` : ""}`).catch((err) => (deps.log(`status not posted: ${(err as Error).message}`), undefined));
    }
    return result;
  } catch (err) {
    if (interrupted) result.code = 143;
    else {
      result.code = result.code === 1 ? 2 : result.code;
      deps.log(`run failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return result;
  } finally {
    if (interrupted) result.interrupted = interrupted;
    if (envId) {
      try {
        if (o.ephemeral) {
          await deps.call("env.down", { env: envId });
          const st = (await deps.call("env.wait", { env: envId, until: "destroyed", timeoutSeconds: 900 })) as EnvStatus;
          result.phase = st.phase;
        } else {
          result.phase = ((await deps.call("env.sleep", { env: envId })) as EnvStatus).phase;
        }
      } catch (err) {
        deps.log(`cleanup failed, the reaper and TTL will catch it: ${(err as Error).message}`);
      }
    }
    if (tempWorktree) await deps.git(["worktree", "remove", "--force", tempWorktree], o.worktree).catch(() => "");
    unregister();
  }
}
