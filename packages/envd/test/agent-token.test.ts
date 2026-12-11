import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentToken, envdCaller } from "../src/mcp/agent-token.js";
import { IpcError } from "../src/protocol/ipc.js";
import { harness } from "./fakes.js";

const cliTokenFile = (token: string) => {
  const f = join(mkdtempSync(join(tmpdir(), "pixie-tok-")), "cli.token");
  writeFileSync(f, token + "\n", { mode: 0o600 });
  return f;
};

describe("agentToken (ouroboros S6, ENV-3)", () => {
  it("uses PIXIE_ENV_TOKEN when it is set, without touching the CLI token", async () => {
    let connected = false;
    const t = await agentToken({ env: { PIXIE_ENV_TOKEN: "pxe_given" }, socket: "/nope", cliToken: "/nope", connect: async () => { connected = true; throw new Error("no"); } });
    expect([t, connected]).toEqual(["pxe_given", false]);
  });

  it("otherwise mints an agent-scoped token for the operator and never acts with admin verbs", async () => {
    const h = harness();
    const admin = h.api.mint({ principal: "user:alice", envs: "all", verbs: "admin" }).token;
    let closed = false;
    const token = await agentToken({
      env: {}, socket: "/sock", cliToken: cliTokenFile(admin), owner: () => "alice",
      connect: async (_s, t) => ({ call: (m: never, p: never) => h.api.handle(h.api.authenticate(t), m, p) as never, close: () => { closed = true; } }),
    });
    const scope = h.api.authenticate(token);
    expect(scope).toEqual({ principal: "user:alice", envs: "own", verbs: "agent" });
    expect(closed).toBe(true);
    await expect(h.api.handle(scope, "admin.usage", {})).rejects.toMatchObject({ code: "forbidden" });
    await expect(h.api.handle(scope, "admin.tokenMint", { scope: { principal: "x", envs: "all", verbs: "admin" } })).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("the MCP server's connection (design §5.1)", () => {
  it("mints its agent token once, and reuses it when it reconnects after envd restarts", async () => {
    let mints = 0;
    let connects = 0;
    let fail = false;
    const call = envdCaller({
      mint: async () => `pxe_agent_${++mints}`,
      connect: async (token) => {
        connects++;
        expect(token).toBe("pxe_agent_1");
        return {
          call: async () => {
            if (fail) throw new Error("envd closed the connection");
            return "ok";
          },
        };
      },
    });
    expect(await call("env.list", {})).toBe("ok");
    expect(await call("env.list", {})).toBe("ok");
    fail = true;
    await expect(call("env.list", {})).rejects.toThrow(/closed/);
    fail = false;
    expect(await call("env.list", {})).toBe("ok");
    expect([mints, connects]).toEqual([1, 2]);
  });

  it("mints again when envd wasn't up for the first mint", async () => {
    let mints = 0;
    const call = envdCaller({
      mint: async () => {
        if (++mints === 1) throw new Error("connect ENOENT envd.sock");
        return "pxe_agent";
      },
      connect: async () => ({ call: async () => "ok" }),
    });
    await expect(call("env.list", {})).rejects.toThrow(/ENOENT/);
    expect(await call("env.list", {})).toBe("ok");
    expect(mints).toBe(2);
  });

  it("mints a new token and reconnects once when envd refuses the cached one, e.g. after it expired", async () => {
    const minted: string[] = [];
    let valid = "pxe_agent_1";
    let drop = false;
    const call = envdCaller({
      mint: async () => (minted.push(`pxe_agent_${minted.length + 1}`), minted.at(-1)!),
      connect: async (token) => {
        if (token !== valid) throw new IpcError("unauthorized", "unknown or expired token");
        return { call: async () => { if (drop) throw new IpcError("internal", "envd closed the connection"); return "ok"; }, close() {} };
      },
    });
    expect(await call("env.list", {})).toBe("ok");
    drop = true;
    await expect(call("env.list", {})).rejects.toThrow(/closed/);
    drop = false;
    valid = "pxe_agent_2"; // the first token expired while the connection was down
    expect(await call("env.list", {})).toBe("ok");
    expect(minted).toEqual(["pxe_agent_1", "pxe_agent_2"]);
  });

  it("keeps a healthy connection after a tool call fails, and closes a dropped one", async () => {
    let connects = 0;
    let closed = 0;
    let drop = false;
    const call = envdCaller({
      mint: async () => "pxe_agent",
      connect: async () => {
        connects++;
        return {
          call: async (method) => {
            if (drop) throw new IpcError("internal", "envd closed the connection");
            if (method === "env.status") throw new IpcError("not_found", "no env env_x");
            return "ok";
          },
          close: () => void closed++,
        };
      },
    });
    await expect(call("env.status", { env: "env_x" })).rejects.toThrow(/no env/);
    expect(await call("env.list", {})).toBe("ok");
    expect(connects).toBe(1);
    drop = true;
    await expect(call("env.list", {})).rejects.toThrow(/closed/);
    drop = false;
    expect(await call("env.list", {})).toBe("ok");
    expect([connects, closed]).toEqual([2, 1]);
  });
});
