import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli, type CliIo } from "../src/cli.js";
import { statePaths } from "../src/daemon.js";
import { runHook } from "../src/hooks/hook.js";
import { silentLogger } from "../src/log.js";
import { listen } from "../src/server.js";
import { harness } from "./fakes.js";

const saved = { home: process.env.HOME, pixie: process.env.PIXIE_ENV_HOME, token: process.env.PIXIE_ENV_TOKEN };
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((f) => f());
  for (const [k, v] of [["HOME", saved.home], ["PIXIE_ENV_HOME", saved.pixie], ["PIXIE_ENV_TOKEN", saved.token]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function cli(...argv: string[]) {
  return cliWith({}, ...argv);
}

async function cliWith(io: Partial<CliIo>, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: (s) => out.push(s), err: (s) => err.push(s), ...io });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("pixie-env mcp-config (design §11.3)", () => {
  it("prints an .mcp.json entry and hooks carrying a freshly minted agent-scoped token", async () => {
    const h = harness();
    const state = mkdtempSync(join(tmpdir(), "pixie-cli-"));
    const paths = statePaths(state);
    const server = await listen(h.api, paths.socket, silentLogger);
    cleanup.push(() => server.close());
    writeFileSync(paths.cliToken, h.api.mint({ principal: "user:alice", envs: "all", verbs: "admin" }).token + "\n");
    process.env.PIXIE_ENV_HOME = state;
    delete process.env.PIXIE_ENV_TOKEN;
    const r = await cli("mcp-config", "--principal", "session:t1", "--ttl", "8");
    expect(r.code).toBe(0);
    const cfg = JSON.parse(r.out);
    expect(cfg.mcpServers["pixie-env"].type).toBe("http");
    const token = /^Bearer (.+)$/.exec(cfg.mcpServers["pixie-env"].headers.Authorization as string)![1]!;
    expect(token).not.toBe(readFileSync(paths.cliToken, "utf8").trim());
    expect(h.api.authenticate(token)).toMatchObject({ principal: "session:t1", envs: "own", verbs: "agent" });
    expect(Object.keys(cfg.hooks)).toEqual(["SessionStart", "PostToolUse", "SessionEnd"]);
    expect(cfg.hooks.PostToolUse[0].matcher).toMatch(/Edit.*Write/);
    // The hooks act with the same session token, so an ephemeral session's end sleeps only its own envs.
    for (const event of ["SessionStart", "PostToolUse", "SessionEnd"]) {
      expect(cfg.hooks[event][0].hooks[0].command).toBe(`PIXIE_ENV_TOKEN=${token} pixie-env-hook ${({ SessionStart: "session-start", PostToolUse: "post-tool-use", SessionEnd: "session-end" } as Record<string, string>)[event]}`);
    }
  });

  it("with --ephemeral, wires SessionEnd to sleep the session's envs; without it, SessionEnd sleeps none", async () => {
    const h = harness();
    const state = mkdtempSync(join(tmpdir(), "pixie-cli-"));
    const paths = statePaths(state);
    const server = await listen(h.api, paths.socket, silentLogger);
    cleanup.push(() => server.close());
    writeFileSync(paths.cliToken, h.api.mint({ principal: "user:alice", envs: "all", verbs: "admin" }).token + "\n");
    process.env.PIXIE_ENV_HOME = state;
    delete process.env.PIXIE_ENV_TOKEN;
    const sessionEnd = async (...flags: string[]) => {
      const cfg = JSON.parse((await cli("mcp-config", "--principal", "session:t2", ...flags)).out);
      const command = cfg.hooks.SessionEnd[0].hooks[0].command as string;
      // Run the hook with exactly the environment the printed command sets.
      const env = Object.fromEntries(command.split(" ").filter((w) => /^[A-Z_]+=/.test(w)).map((w) => w.split("=", 2) as [string, string]));
      const calls: string[] = [];
      await runHook("session-end", { cwd: "/wt" }, (async (m: string) => (calls.push(m), m === "env.list" ? [{ id: "env_1", phase: "ready" }] : {})) as never, env);
      return { cfg, calls };
    };
    const eph = await sessionEnd("--ephemeral");
    expect(eph.cfg.hooks.SessionEnd[0].hooks[0].command).toMatch(/^PIXIE_ENV_TOKEN=pxe_\S+ PIXIE_ENV_EPHEMERAL=1 pixie-env-hook session-end$/);
    expect(eph.cfg.hooks.SessionStart[0].hooks[0].command).not.toContain("PIXIE_ENV_EPHEMERAL");
    expect(eph.calls).toEqual(["env.list", "env.sleep"]);
    expect((await sessionEnd()).calls).toEqual([]);
  });
});

describe("pixie-env install-service (design §12.3)", () => {
  it.each([
    ["linux", ".config/systemd/user/pixie-envd.service", /ExecStart=.*\/opt\/envd\/bin\/envd\.js/],
    ["darwin", "Library/LaunchAgents/com.pixie.envd.plist", /<string>\/opt\/envd\/bin\/envd\.js<\/string>/],
  ])("writes the %s unit that runs envd", async (platform, path, content) => {
    const home = mkdtempSync(join(tmpdir(), "pixie-home-"));
    process.env.HOME = home;
    const r = await cli("install-service", "--platform", platform, "--envd", "/opt/envd/bin/envd.js");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`wrote ${join(home, path)}`);
    expect(readFileSync(join(home, path), "utf8")).toMatch(content);
  });
});

describe("the service units envd ships (design §12.3)", () => {
  it("are in service/ and run envd", () => {
    const dir = new URL("../service/", import.meta.url);
    expect(readFileSync(new URL("pixie-envd.service", dir), "utf8")).toMatch(/^ExecStart=.*envd/m);
    expect(readFileSync(new URL("com.pixie.envd.plist", dir), "utf8")).toMatch(/<key>ProgramArguments<\/key>[\s\S]*envd/);
  });
});
