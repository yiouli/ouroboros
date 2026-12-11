import { describe, expect, it } from "vitest";
import { runHook, sessionContext } from "../src/hooks/hook.js";
import { IpcError } from "../src/protocol/ipc.js";
import type { EnvStatus } from "../src/protocol/types.js";

const ready = {
  id: "env_1", slug: "feat-login-3f9a", phase: "ready", behind: false,
  urls: { web: "http://web.feat-login-3f9a.localhost:7480", api: "http://api.feat-login-3f9a.localhost:7480" },
} as unknown as EnvStatus;

function caller(status: EnvStatus | null) {
  const calls: [string, unknown][] = [];
  const call = async (m: string, p: unknown) => {
    calls.push([m, p]);
    if (m === "env.status") {
      if (!status) throw new IpcError("not_found", "no env for this worktree; run env_up");
      return status;
    }
    return {};
  };
  return { calls, call: call as never };
}

describe("Claude Code hooks (design §12.2)", () => {
  it("SessionStart adds the env's status and URLs to the context", async () => {
    const { call } = caller(ready);
    expect(JSON.parse(await runHook("session-start", { cwd: "/wt" }, call))).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: "pixie-env: environment feat-login-3f9a is ready.\n- web: http://web.feat-login-3f9a.localhost:7480\n- api: http://api.feat-login-3f9a.localhost:7480",
      },
    });
  });

  it("SessionStart points at env_up when there is no env", async () => {
    const { call } = caller(null);
    expect(JSON.parse(await runHook("session-start", { cwd: "/wt" }, call)).hookSpecificOutput.additionalContext)
      .toBe("pixie-env: this worktree has no environment yet. Call env_up (wait_seconds: 600) to get a full stack running its code.");
  });

  it("puts needsHuman and stale state in the context", () => {
    expect(sessionContext({ ...ready, behind: true, needsHuman: "run: aws sso login" } as EnvStatus))
      .toBe("pixie-env: environment feat-login-3f9a is ready and behind this worktree's code (run env_up).\n- web: http://web.feat-login-3f9a.localhost:7480\n- api: http://api.feat-login-3f9a.localhost:7480\nNeeds a person: run: aws sso login");
  });

  it("PostToolUse on an edit records activity, and does nothing for reads", async () => {
    const c = caller(ready);
    expect(await runHook("post-tool-use", { cwd: "/wt", tool_name: "Edit" }, c.call)).toBe("");
    await runHook("post-tool-use", { cwd: "/wt", tool_name: "Read" }, c.call);
    expect(c.calls).toEqual([["env.status", { worktree: "/wt" }]]);
  });

  it("Stop blocks while the env is behind, only when the gate is on", async () => {
    const { call } = caller({ ...ready, behind: true } as EnvStatus);
    expect(await runHook("stop", { cwd: "/wt" }, call)).toBe("");
    expect(JSON.parse(await runHook("stop", { cwd: "/wt" }, call, { PIXIE_ENV_STOP_GATE: "1" }))).toMatchObject({ decision: "block" });
    expect(await runHook("stop", { cwd: "/wt", stop_hook_active: true }, call, { PIXIE_ENV_STOP_GATE: "1" })).toBe("");
  });

  it("SessionEnd sleeps every live env an ephemeral session's principal owns, not only this worktree's", async () => {
    const calls: [string, unknown][] = [];
    const envs = [
      { id: "env_1", phase: "ready" }, { id: "env_2", phase: "failed" }, { id: "env_3", phase: "building" },
      { id: "env_4", phase: "sleeping" }, { id: "env_5", phase: "destroyed" },
    ];
    const call = (async (m: string, p: unknown) => {
      calls.push([m, p]);
      return m === "env.list" ? envs : {};
    }) as never;
    await runHook("session-end", { cwd: "/wt" }, call, { PIXIE_ENV_EPHEMERAL: "1", PIXIE_ENV_TOKEN: "pxe_session" });
    expect(calls).toEqual([["env.list", {}], ["env.sleep", { env: "env_1" }], ["env.sleep", { env: "env_2" }], ["env.sleep", { env: "env_3" }]]);
  });

  it("SessionEnd sleeps nothing without the session's own token, so the admin CLI token can't put every env to sleep", async () => {
    const calls: [string, unknown][] = [];
    const call = (async (m: string, p: unknown) => (calls.push([m, p]), m === "env.list" ? [{ id: "env_1", phase: "ready" }] : {})) as never;
    await runHook("session-end", { cwd: "/wt" }, call, { PIXIE_ENV_EPHEMERAL: "1" });
    expect(calls).toEqual([]);
  });

  it("SessionEnd keeps sleeping the other envs when one sleep fails", async () => {
    const slept: string[] = [];
    const call = (async (m: string, p: { env?: string }) => {
      if (m === "env.list") return [{ id: "env_1", phase: "ready" }, { id: "env_2", phase: "ready" }];
      if (p.env === "env_1") throw new Error("env env_1 was destroyed meanwhile");
      slept.push(p.env!);
      return {};
    }) as never;
    await runHook("session-end", { cwd: "/wt" }, call, { PIXIE_ENV_EPHEMERAL: "1", PIXIE_ENV_TOKEN: "pxe_session" });
    expect(slept).toEqual(["env_2"]);
  });

  it("SessionEnd leaves envs alone when the session isn't ephemeral", async () => {
    const c = caller(ready);
    await runHook("session-end", { cwd: "/wt" }, c.call);
    expect(c.calls).toEqual([]);
  });

  it("PostToolUse records activity for Write, MultiEdit and NotebookEdit as for Edit", async () => {
    for (const tool of ["Write", "MultiEdit", "NotebookEdit"]) {
      const c = caller(ready);
      await runHook("post-tool-use", { cwd: "/wt", tool_name: tool }, c.call);
      expect(c.calls).toEqual([["env.status", { worktree: "/wt" }]]);
    }
  });

  it("never fails the session when envd is unreachable", async () => {
    const call = (async () => {
      throw new Error("connect ENOENT envd.sock");
    }) as never;
    expect(await runHook("session-start", { cwd: "/wt" }, call)).toBe("");
  });
});
