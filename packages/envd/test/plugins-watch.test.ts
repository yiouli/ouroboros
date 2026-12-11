/**
 * A machine out of file watchers (fs.watch throwing ENOSPC) still loads and runs its plugins; only reloading on save
 * is lost. Found by the CI machine suite, whose client role failed to start on a machine at its inotify limit.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  watch: () => { throw Object.assign(new Error("ENOSPC: System limit for number of file watchers reached"), { code: "ENOSPC" }); },
}));

describe("plugins on a machine out of file watchers", () => {
  it("load and run, and the host says it can't watch them", async () => {
    const { FilePluginHost } = await import("../src/plugins/loader.js");
    const dir = mkdtempSync(join(tmpdir(), "pixie-watch-"));
    mkdirSync(join(dir, "projects", "shop"), { recursive: true });
    writeFileSync(join(dir, "projects", "shop", "plugin.mjs"), "export default { name: 'shop', async beforeSync() { globalThis.__ran = true; } };\n");
    const warned: string[] = [];
    const log = { info: () => {}, error: () => {}, debug: () => {}, warn: (m: string) => void warned.push(m) };
    const host = new FilePluginHost({ stateDir: dir, secret: async () => null, log: log as never });
    await host.start([{ project: "shop", file: join(dir, "projects", "shop", "plugin.mjs") }]);
    await host.get("shop")!.beforeSync!({} as never);
    expect((globalThis as { __ran?: boolean }).__ran).toBe(true);
    expect(warned).toEqual(["can't watch the plugin for changes; it reloads only when envd restarts"]);
    host.stop();
  });
});
