/**
 * runCli's own commands (design §11.1): each of ssh, doctor, install-service, mcp-config, lint and run is
 * dispatched to its handler, not to the daemon's verbs. Where a handler would do real work, a stand-in does it:
 * the suite runner, the docker binary on PATH, and $HOME.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { statePaths } from "../src/daemon.js";
import { silentLogger } from "../src/log.js";
import { listen } from "../src/server.js";
import { harness, WT } from "./fakes.js";

const runSuite = vi.hoisted(() => vi.fn(async (_deps: unknown, _o: unknown) => ({ code: 7, phase: "sleeping" })));
vi.mock("../src/run.js", async (orig) => ({ ...(await orig<typeof import("../src/run.js")>()), runSuite }));

const saved = { home: process.env.HOME, pixie: process.env.PIXIE_ENV_HOME, token: process.env.PIXIE_ENV_TOKEN, path: process.env.PATH, cwd: process.cwd() };
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((f) => f());
  process.chdir(saved.cwd);
  for (const [k, v] of [["HOME", saved.home], ["PIXIE_ENV_HOME", saved.pixie], ["PIXIE_ENV_TOKEN", saved.token], ["PATH", saved.path]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A daemon's socket in a fresh state dir, serving the harness's API, with a stand-in docker first on PATH. */
async function served(opts: Parameters<typeof harness>[0] = {}) {
  const h = harness(opts);
  const state = mkdtempSync(join(tmpdir(), "pixie-cmds-"));
  const paths = statePaths(state);
  const server = await listen(h.api, paths.socket, silentLogger);
  cleanup.push(() => server.close());
  writeFileSync(paths.cliToken, h.api.mint({ principal: "user:alice", envs: "all", verbs: "admin" }).token + "\n");
  process.env.PIXIE_ENV_HOME = state;
  delete process.env.PIXIE_ENV_TOKEN;
  const bin = join(state, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), `#!/bin/sh\ncase "$1 $2" in\n  "info --format") echo 27.0.1 ;;\n  "compose version") echo 2.29.1 ;;\n  *) exit 1 ;;\nesac\n`);
  chmodSync(join(bin, "docker"), 0o755);
  process.env.PATH = `${bin}:${saved.path}`;
  return { h, state, paths };
}

describe("the pixie-env CLI's own commands (design §11.1)", () => {
  it("dispatches ssh, doctor, install-service, mcp-config, lint and run to their handlers (CLI-2)", async () => {
    const { h, paths } = await served({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    expect((await h.controller.status(st.id)).phase).toBe("ready");

    // ssh: refused for an env of this machine's own envd, which only a hosted service's environments take.
    const ssh = await cli("ssh", st.slug, "--", "uptime");
    expect(ssh.code).toBe(2);
    expect(ssh.err).toContain(`${st.slug} runs on this machine's `);
    expect(ssh.err).toContain("ssh is for a hosted service's environments (use pixie-env exec)");

    // doctor: its checks, ending with envd reached on this state dir's socket.
    const doctor = await cli("doctor");
    expect(doctor.out).toMatch(/^ok {4}state dir: /m);
    expect(doctor.out).toMatch(/^ok {4}docker and compose 2\.24\+$/m);
    expect(doctor.out).toContain(`ok    envd: ${paths.socket}`);

    // install-service: the systemd user unit, under $HOME, running the named envd.
    process.env.HOME = mkdtempSync(join(tmpdir(), "pixie-cmds-home-"));
    const install = await cli("install-service", "--platform", "linux", "--envd", "/opt/pixie/envd.js");
    expect(install.code).toBe(0);
    const unit = join(process.env.HOME, ".config/systemd/user/pixie-envd.service");
    expect(install.out).toContain(`wrote ${unit}`);
    expect(readFileSync(unit, "utf8")).toMatch(/^ExecStart=.*\/opt\/pixie\/envd\.js/m);

    // mcp-config: an .mcp.json entry with a token the daemon minted for the named principal.
    const mcp = await cli("mcp-config", "--principal", "session:cmds");
    expect(mcp.code).toBe(0);
    const token = /^Bearer (.+)$/.exec(JSON.parse(mcp.out).mcpServers["pixie-env"].headers.Authorization as string)![1]!;
    expect(h.api.authenticate(token)).toMatchObject({ principal: "session:cmds", verbs: "agent" });

    // lint: this worktree's spec, checked without the daemon.
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "pixie-cmds-lint-")));
    writeFileSync(join(repo, "compose.env.yaml"), "x-env:\n  version: 1\n  project: shop\n  expose:\n    web: { service: web, port: 3000 }\nservices:\n  web:\n    image: nginx\n");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    process.chdir(repo);
    const lint = await cli("lint");
    expect(lint.code).toBe(0);
    expect(lint.out.split("\n")[0]).toBe(`${join(repo, "compose.env.yaml")}: 0 errors, 0 warnings`);

    // run: the scheduled suite's runner, with the name, the command and this worktree.
    const run = await cli("run", "--name", "nightly", "--no-reset", "--", "pnpm", "e2e");
    expect(run.code).toBe(7);
    expect(run.err).toBe("run nightly: exit 7; env sleeping");
    expect(runSuite).toHaveBeenCalledTimes(1);
    expect(runSuite.mock.calls[0]![1]).toEqual({ worktree: repo, name: "nightly", ephemeral: false, argv: ["pnpm", "e2e"], resetData: false, report: true });
  }, 60_000);
});

describe("pixie-env ls --json (GH-972)", () => {
  it("prints the env.list result as one JSON array, each env with its slug and phase", async () => {
    const { h } = await served({ remote: true });
    const st = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const r = await cli("ls", "--json");
    expect(r.code).toBe(0);
    const envs = JSON.parse(r.out) as { slug: string; phase: string }[];
    expect(envs.map((e) => [e.slug, e.phase])).toEqual([[st.slug, "ready"]]);
  }, 60_000);

  it("prints [] with no envs", async () => {
    await served({ remote: true });
    const r = await cli("ls", "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual([]);
  }, 60_000);
});
