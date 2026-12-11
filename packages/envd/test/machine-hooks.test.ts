/**
 * ACX-17: in the hosted mode, machine hooks on a developer's machine load the local plugin,
 * ~/.pixie-env/projects/<project>/plugin.ts, whose secrets resolve env:, keychain: and file: there (never aws-sm:);
 * a beforeSync that throws refuses the up before anything is fingerprinted or pushed.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { secretResolver } from "../src/agent/secrets.js";
import { HostedProjects } from "../src/local/hosted-projects.js";
import { createLogger } from "../src/log.js";
import { FilePluginHost } from "../src/plugins/loader.js";

function setup(plugin: string, env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "pixie-home-"));
  mkdirSync(join(home, "projects", "hello"), { recursive: true });
  writeFileSync(join(home, "projects", "hello", "plugin.mjs"), plugin);
  writeFileSync(join(home, "token.txt"), "from-a-file\n");
  const wt = mkdtempSync(join(tmpdir(), "pixie-wt-"));
  const host = new FilePluginHost({ stateDir: home, secret: secretResolver({ env }), log: createLogger({ level: "error" }) });
  const ensured: string[] = [];
  const plugins = Object.assign(host, { ensure: async (p: string) => { ensured.push(p); await host.start([{ project: p, file: join(home, "projects", p, "plugin.mjs") }]); } });
  const order: string[] = [];
  const hosted = new HostedProjects({
    workspace: { topLevel: async (w: string) => w, mainRepo: async (w: string) => w, realpath: async (w: string) => w,
      fingerprint: async () => { order.push("fingerprint"); throw new Error("stop here"); } } as never,
    control: { resolve: async () => ({ project: "hello" }), findByKey: async () => null } as never,
    relay: { syncPlan: async () => { order.push("syncPlan"); return { shipIgnored: [], exclude: [], runtimes: { allowed: ["ec2"] }, specDigest: null }; } } as never,
    worktrees: {} as never, machineId: "m", evidenceDir: home, projects: {}, plugins,
  });
  return { home, wt, hosted, order, ensured, up: () => hosted.prepareUp({ worktree: wt, project: "hello" }) };
}

describe("ACX-17: machine hooks in the client role", () => {
  it("load ~/.pixie-env/projects/<project>/plugin and run beforeSync with env: and file: secrets resolved here", async () => {
    const s = setup(`export default { name: "hello", async beforeSync(ctx) {
      const a = await ctx.secret("env:HELLO_TOKEN"); const b = await ctx.secret("file:" + ${JSON.stringify("")} + process.env.PIXIE_TEST_HOME + "/token.txt");
      globalThis.__seen = [ctx.project, ctx.worktree, a, b]; } };`, { HELLO_TOKEN: "from-env" });
    process.env.PIXIE_TEST_HOME = s.home;
    await expect(s.up()).rejects.toThrow(/stop here/);
    expect(s.ensured).toEqual(["hello"]);
    expect((globalThis as { __seen?: unknown }).__seen).toEqual(["hello", s.wt, "from-env", "from-a-file"]);
    // The hook ran first: then the executor's sync plan, then the fingerprint.
    expect(s.order).toEqual(["syncPlan", "fingerprint"]);
  });

  it("a beforeSync that throws refuses the up before the sync plan or the fingerprint", async () => {
    const s = setup(`export default { name: "hello", async beforeSync() { throw new Error("apps/api/.env is missing"); } };`);
    await expect(s.up()).rejects.toThrow(/beforeSync: apps\/api\/\.env is missing/);
    expect(s.order).toEqual([]);
  });

  it("an aws-sm: secret is refused on the developer's machine", async () => {
    const s = setup(`export default { name: "hello", async beforeSync(ctx) { await ctx.secret("aws-sm:pixie-env/hello/x"); } };`);
    await expect(s.up()).rejects.toThrow(/aws-sm: references resolve on the account executor only/);
  });

  it("without a local plugin, the up goes on", async () => {
    const s = setup("");
    await expect(s.up()).rejects.toThrow(/stop here/);
    expect(s.order).toEqual(["syncPlan", "fingerprint"]);
  });
});
