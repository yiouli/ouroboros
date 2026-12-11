/**
 * Claude Code hooks (design §12.2), run by `pixie-env-hook <event>` with the hook's JSON on stdin.
 * Returns what to print on stdout; an empty string means "nothing to add". A hook never blocks the
 * agent because envd is unreachable.
 */
import { IpcError, type Method, type Params } from "../protocol/ipc.js";
import type { EnvStatus } from "../protocol/types.js";

export type HookEvent = "session-start" | "post-tool-use" | "stop" | "session-end";

export type HookCall = <M extends Method>(method: M, params: Params[M]) => Promise<unknown>;

export interface HookEnv {
  /** `1`: the Stop hook blocks while this worktree's env is behind its code. */
  PIXIE_ENV_STOP_GATE?: string;
  /** `1`: envs this session's principal owns go to sleep when the session ends. */
  PIXIE_ENV_EPHEMERAL?: string;
  /** The session's own token. Without it the hook acts with the operator's CLI token, which sees every env. */
  PIXIE_ENV_TOKEN?: string;
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export async function runHook(event: HookEvent, input: Record<string, unknown>, call: HookCall, env: HookEnv = {}): Promise<string> {
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  const status = async (): Promise<EnvStatus | null> => {
    try {
      return (await call("env.status", { worktree: cwd })) as EnvStatus;
    } catch (err) {
      if (err instanceof IpcError && err.code === "not_found") return null;
      throw err;
    }
  };
  try {
    switch (event) {
      case "session-start": {
        const st = await status();
        return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: sessionContext(st) } });
      }
      case "post-tool-use": {
        // Staleness is computed lazily from the tree id; this only records activity.
        if (EDIT_TOOLS.has(String(input.tool_name ?? ""))) await status();
        return "";
      }
      case "stop": {
        if (env.PIXIE_ENV_STOP_GATE !== "1" || input.stop_hook_active === true) return "";
        const st = await status();
        if (!st || st.phase === "destroyed") return "";
        if (st.behind) {
          return JSON.stringify({
            decision: "block",
            reason: `The pixie-env environment ${st.slug} is behind this worktree's code. Run env_up, then verify_run with gates: true, before finishing.`,
          });
        }
        // The gate: a passing gates run for exactly this tree (design §12.2).
        if (!st.verified || st.verified.treeId !== st.worktreeTreeId || !st.verified.gatesPassed) {
          const why = !st.verified || st.verified.treeId !== st.worktreeTreeId ? "has no verify run for this code" : `failed its gates (verdict ${st.verified.verdict}, evidence in ${st.verified.bundlePath})`;
          return JSON.stringify({ decision: "block", reason: `The pixie-env environment ${st.slug} ${why}. Run verify_run with gates: true and fix any failure before finishing.` });
        }
        return "";
      }
      case "session-end": {
        // An ephemeral principal's envs end with its session: every one this token owns sleeps (design §11.3).
        // Only with the session's own token: env.list then returns only the envs its principal owns.
        if (env.PIXIE_ENV_EPHEMERAL !== "1" || !env.PIXIE_ENV_TOKEN) return "";
        const envs = (await call("env.list", {})) as EnvStatus[];
        const live = envs.filter((e) => !["sleeping", "destroying", "destroyed"].includes(e.phase));
        await Promise.allSettled(live.map((e) => call("env.sleep", { env: e.id })));
        return "";
      }
    }
  } catch {
    return "";
  }
}

export function sessionContext(st: EnvStatus | null): string {
  if (!st || st.phase === "destroyed") {
    return "pixie-env: this worktree has no environment yet. Call env_up (wait_seconds: 600) to get a full stack running its code.";
  }
  const lines = [`pixie-env: environment ${st.slug} is ${st.phase}${st.behind ? " and behind this worktree's code (run env_up)" : ""}.`];
  for (const [route, url] of Object.entries(st.urls)) lines.push(`- ${route}: ${url}`);
  if (st.needsHuman) lines.push(`Needs a person: ${st.needsHuman}`);
  else if (st.lastError) lines.push(`Last error (${st.failedStep ?? "?"}): ${st.lastError.message}`);
  return lines.join("\n");
}
