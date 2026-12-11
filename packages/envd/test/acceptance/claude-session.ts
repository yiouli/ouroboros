/**
 * Drives real Claude Code sessions for acceptance checks 19 and 20 (design sections 15 and 16): its
 * own envd on free ports with the `hello` profile, hello-stack worktrees, and `claude -p` sessions
 * with the ob plugin, one prompt at a time, with the memory of the envd processes each session starts.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { EnvdClient } from "../../src/protocol/ipc.js";

export const RUN = process.env.PIXIE_ENV_E2E_DOCKER === "1" && process.env.PIXIE_ENV_E2E_CLAUDE === "1";
const PKG = fileURLToPath(new URL("../..", import.meta.url));
const PLUGIN = join(PKG, "../../plugins/ouroboros");
const dist = (b: string) => join(PKG, `dist/bin/${b}.js`);
const ENVD_PROCESS = /pixie-env-browser-mcp|pixie-env-mcp|playwright-mcp|@playwright\/mcp|npm exec/;

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@x", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@x" } }).toString();

export interface Machine { home: string; env: NodeJS.ProcessEnv; worktree(name: string): string; envId(worktree: string): Promise<string>; stop(): Promise<void> }

/** Its own envd under a temporary PIXIE_ENV_HOME, so an envd the operator runs is untouched. */
export async function startMachine(): Promise<Machine> {
  const root = mkdtempSync(join(tmpdir(), "pxe-cc-"));
  const home = join(root, "h");
  mkdirSync(join(home, "projects/hello"), { recursive: true, mode: 0o700 });
  const repo = join(root, "repo");
  cpSync(join(PKG, "examples/hello-stack"), repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main"); git(repo, "add", "-A"); git(repo, "commit", "-qm", "hello-stack");
  // The plugin imports its types by package name; a copy outside the workspace reads them from dist.
  writeFileSync(join(home, "projects/hello/plugin.ts"), readFileSync(join(PKG, "examples/profiles/hello/plugin.ts"), "utf8").replace('"@pixie/envd/plugin"', JSON.stringify(join(PKG, "dist/plugins/api.js"))));
  const mcpPort = await freePort();
  writeFileSync(join(home, "config.yaml"), `gateway: { port: ${await freePort()} }\nmcp: { port: ${mcpPort} }\nlimits: { local: { max_envs: 2, min_free_mem_gb: 0 } }\nprojects:\n  hello:\n    repo: ${repo}\n`, { mode: 0o600 });
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const b of ["pixie-env"]) {
    writeFileSync(join(bin, b), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(dist(b))} "$@"\n`, { mode: 0o755 });
  }
  const env: NodeJS.ProcessEnv = { ...process.env, PIXIE_ENV_HOME: home, PIXIE_ENV_MCP_URL: `http://127.0.0.1:${mcpPort}/mcp`, PATH: `${bin}:${process.env.PATH}` };
  for (const k of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_PROJECT_DIR", "CLAUDE_PID", "CLAUDE_CODE_CHILD_SESSION", "PIXIE_ENV_TOKEN"]) delete env[k];
  const envd: ChildProcess = spawn(process.execPath, [dist("envd")], { env, stdio: ["ignore", "ignore", openSync(join(root, "envd.stderr"), "a")] });
  const deadline = Date.now() + 60_000;
  while (!existsSync(join(home, "envd.sock")) || !existsSync(join(home, "mcp.token"))) {
    if (Date.now() > deadline) throw new Error(`envd did not start: ${readFileSync(join(root, "envd.stderr"), "utf8").slice(-1500)}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  const worktrees: string[] = [];
  const cli = async <T>(fn: (c: EnvdClient) => Promise<T>) => {
    const client = await EnvdClient.connect(join(home, "envd.sock"), readFileSync(join(home, "cli.token"), "utf8").trim(), "cli");
    try { return await fn(client); } finally { client.close(); }
  };
  return {
    home, env,
    worktree(name) {
      const wt = join(root, name);
      git(repo, "worktree", "add", "-q", "-b", name, wt);
      worktrees.push(wt);
      execFileSync(process.execPath, [dist("pixie-env"), "up", "--wait", "600"], { cwd: wt, env, stdio: "ignore" });
      return wt;
    },
    async envId(worktree) {
      return cli(async (c) => ((await c.call("env.status", { worktree })) as { id: string }).id);
    },
    async stop() {
      // Tear every environment down before envd goes, so no stack outlives the check, pass or fail.
      for (const wt of worktrees) {
        await cli(async (c) => {
          const { id } = (await c.call("env.status", { worktree: wt })) as { id: string };
          await c.call("env.down", { env: id });
          await c.call("env.wait", { env: id, until: "destroyed", timeoutSeconds: 180 });
        }).catch(() => {});
      }
      envd.kill("SIGTERM");
      await new Promise((r) => envd.once("exit", r));
    },
  };
}

export interface Session { ask(prompt: string): Promise<{ result: string; toolResults: string[] }>; envdMemoryMb(): number; close(): Promise<void> }

/** A `claude -p` session with the ob plugin in `cwd`, kept open on stream-json stdin. */
export function startSession(m: Machine, cwd: string): Session {
  const claude = spawn("claude", ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--plugin-dir", PLUGIN, "--permission-mode", "bypassPermissions"], { cwd, env: m.env, stdio: ["pipe", "pipe", "ignore"] });
  const waiting: ((e: any) => void)[] = [];
  createInterface({ input: claude.stdout! }).on("line", (l) => { let e: any; try { e = JSON.parse(l); } catch { return; } for (const w of waiting) w(e); });
  return {
    ask(prompt) {
      return new Promise((resolve) => {
        const toolResults: string[] = [];
        const on = (e: any) => {
          if (e.type === "user") for (const c of e.message?.content ?? []) if (c.type === "tool_result") toolResults.push(typeof c.content === "string" ? c.content : JSON.stringify(c.content));
          if (e.type === "result") { waiting.splice(waiting.indexOf(on), 1); resolve({ result: String(e.result ?? ""), toolResults }); }
        };
        waiting.push(on);
        claude.stdin!.write(JSON.stringify({ type: "user", message: { role: "user", content: prompt } }) + "\n");
      });
    },
    envdMemoryMb() {
      const rows = execFileSync("ps", ["-eo", "pid=,ppid=,rss=,args="]).toString().trim().split("\n").map((l) => {
        const [pid, ppid, rss, ...a] = l.trim().split(/\s+/);
        return { pid: Number(pid), ppid: Number(ppid), rss: Number(rss), args: a.join(" ") };
      });
      const inTree = new Set([claude.pid!]);
      for (let grew = true; grew;) { grew = false; for (const r of rows) if (inTree.has(r.ppid) && !inTree.has(r.pid)) { inTree.add(r.pid); grew = true; } }
      return rows.filter((r) => inTree.has(r.pid) && r.pid !== claude.pid && ENVD_PROCESS.test(r.args)).reduce((kb, r) => kb + r.rss, 0) / 1024;
    },
    async close() {
      claude.stdin!.end();
      await new Promise((r) => claude.once("exit", r));
    },
  };
}
