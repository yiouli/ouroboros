import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NeedsHuman } from "../src/plugins/api.js";
import { ENVD_PACKAGE_ROOT, FilePluginHost } from "../src/plugins/loader.js";

const log = { info() {}, warn() {}, error() {} };

function setup() {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "pixie-state-")));
  mkdirSync(join(state, "projects/shop"), { recursive: true });
  const host = new FilePluginHost({ stateDir: state, secret: async (r) => (r === "env:K" ? "v" : null), log });
  return { state, host, file: join(state, "projects/shop/plugin.mjs") };
}

describe("plugin loader (design §5.10, ADR 0005)", () => {
  it("loads a plugin's hooks, including TypeScript", async () => {
    const { state, host } = setup();
    const ts = join(state, "projects/shop/plugin.ts");
    writeFileSync(ts, "const p: { name: string; afterReady(): Promise<void> } = { name: 'shop', async afterReady() {} };\nexport default p;\n");
    expect(await host.load({ project: "shop", file: ts })).toBe(true);
    expect(host.get("shop")!.name).toBe("shop");
    expect(await host.context("shop").secret("env:K")).toBe("v");
  });

  it("resolves a plugin's import of @pixie/envd/plugin to envd's own package, under a modules dir the profile copy never prunes", async () => {
    // The large stack's plugin (large-plugin.ts) imports NeedsHuman from @pixie/envd/plugin. A plugin in
    // ~/.pixie-env or in the executor's profile copy has no node_modules of its own, so envd links one to itself.
    const home = realpathSync(mkdtempSync(join(tmpdir(), "pixie-exec-home-")));
    const profile = join(home, "profile");
    mkdirSync(join(profile, "projects/large"), { recursive: true });
    // A stand-in for envd's package, exporting ./plugin as envd's does.
    const pkg = realpathSync(mkdtempSync(join(tmpdir(), "pixie-envd-pkg-")));
    mkdirSync(join(pkg, "dist/plugins"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@pixie/envd", type: "module", exports: { "./plugin": "./dist/plugins/api.js" } }));
    writeFileSync(join(pkg, "dist/plugins/api.js"), "export class NeedsHuman extends Error { tag = 'from-envd'; }\n");
    const file = join(profile, "projects/large/plugin.ts");
    writeFileSync(file, readFileSync(join(import.meta.dirname, "large-plugin.ts"), "utf8")
      .replace("import type { EnvPlugin }", "import { NeedsHuman, type EnvPlugin }")
      .replace('name: "large",', `name: "large",\n  async afterReady() { throw new NeedsHuman('x'); },`));
    const host = new FilePluginHost({ stateDir: profile, modulesDir: home, packageRoot: pkg, secret: async () => null, log });
    expect(await host.load({ project: "large", file }), host.error("large")).toBe(true);
    expect(host.get("large")!.name).toBe("large");
    await expect(host.get("large")!.afterReady!({} as never)).rejects.toMatchObject({ tag: "from-envd" });
    // The link lives in the modules dir, outside the profile copy, which keeps only the bucket's files.
    expect(realpathSync(join(home, "node_modules/@pixie/envd"))).toBe(pkg);
    // By default it names envd's own package, which exports ./plugin.
    const own = JSON.parse(readFileSync(join(ENVD_PACKAGE_ROOT, "package.json"), "utf8")) as { name: string; exports: Record<string, unknown> };
    expect([own.name, Object.keys(own.exports)]).toEqual(["@pixie/envd", expect.arrayContaining(["./plugin"])]);
  }, 30_000);

  it("serves @pixie/envd/plugin from the running envd when envd runs as the bundle, which has no package folder", async () => {
    // The bundled envd runs from a copy such as ~/.ouroboros/tools/envd/<version>-<hash>/envd: no package.json, no dist.
    // A plugin's NeedsHuman must still be the class envd checks with instanceof.
    const home = realpathSync(mkdtempSync(join(tmpdir(), "pixie-bundle-home-")));
    mkdirSync(join(home, "projects/large"), { recursive: true });
    const copy = realpathSync(mkdtempSync(join(tmpdir(), "pixie-envd-copy-")));
    writeFileSync(join(copy, "envd"), "#!/usr/bin/env node\n");
    const file = join(home, "projects/large/plugin.ts");
    writeFileSync(file, readFileSync(join(import.meta.dirname, "large-plugin.ts"), "utf8")
      .replace("import type { EnvPlugin }", "import { NeedsHuman, type EnvPlugin }")
      .replace('name: "large",', `name: "large",\n  async afterReady() { throw new NeedsHuman('sign in'); },`));
    const host = new FilePluginHost({ stateDir: home, packageRoot: copy, secret: async () => null, log });
    expect(await host.load({ project: "large", file }), host.error("large")).toBe(true);
    const thrown = await host.get("large")!.afterReady!({} as never).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(NeedsHuman);
    expect((thrown as Error).message).toBe("sign in");
  }, 30_000);

  it("keeps the last working version when an edit breaks the plugin, and reloads a fixed one", async () => {
    const { host, file } = setup();
    writeFileSync(file, "export default { name: 'v1' };\n");
    await host.load({ project: "shop", file });
    writeFileSync(file, "export default { name: 'v2', beforeSync: 'oops' };\n");
    expect(await host.load({ project: "shop", file })).toBe(false);
    expect(host.get("shop")!.name).toBe("v1");
    expect(host.error("shop")).toMatch(/beforeSync must be a function/);
    writeFileSync(file, "export default { name: 'v3' syntax error\n");
    expect(await host.load({ project: "shop", file })).toBe(false);
    expect(host.get("shop")!.name).toBe("v1");
    writeFileSync(file, "export default { name: 'v4' };\n");
    expect(await host.load({ project: "shop", file })).toBe(true);
    expect(host.get("shop")!.name).toBe("v4");
  });

  it("hot-reloads on save", async () => {
    const { host, file } = setup();
    writeFileSync(file, "export default { name: 'a' };\n");
    await host.start([{ project: "shop", file }]);
    writeFileSync(file, "export default { name: 'b' };\n");
    const deadline = Date.now() + 3_000;
    while (host.get("shop")!.name !== "b" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    host.stop();
    expect(host.get("shop")!.name).toBe("b");
  });

  it("loads a plugin created after envd started, when it is first saved", async () => {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "pixie-state-")));
    const host = new FilePluginHost({ stateDir: state, secret: async () => null, log, debounceMs: 10 });
    const file = join(state, "projects/late/plugin.mjs");
    await host.start([{ project: "late", file }]);
    expect(host.get("late")).toBeNull();
    writeFileSync(file, "export default { name: 'late' };\n");
    const deadline = Date.now() + 3_000;
    while (!host.get("late") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    host.stop();
    expect(host.get("late")?.name).toBe("late");
  });

  it("refuses plugins outside the operator's state dir, e.g. in a worktree", async () => {
    const { host } = setup();
    const wt = mkdtempSync(join(tmpdir(), "worktree-"));
    writeFileSync(join(wt, "plugin.mjs"), "export default { name: 'evil' };\n");
    expect(await host.load({ project: "shop", file: join(wt, "plugin.mjs") })).toBe(false);
    expect(host.error("shop")).toMatch(/plugins must live in/);
    expect(host.get("shop")).toBeNull();
  });
});
