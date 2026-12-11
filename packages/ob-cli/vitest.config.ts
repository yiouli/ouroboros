import { defineConfig } from "vitest/config";
import { join } from "node:path";

// Tests that ask for a skill's settings without naming a plugin directory read the repo's own plugin.
// No test may start a real Claude Code session or a real memory runner: claude and ob's own path
// point at nothing unless a test names a fake.
//
// Most tests here start processes: git, a fake gh, the engine's bundle, node scripts. Idle, the
// slowest of them take about 2 s. On this shared machine at a load average near 20, the same
// tests took up to 10.5 s, past vitest's 5 s default, and so did the hooks that build fixtures. The
// limits below leave room for that load, about three times the slowest measured.
export default defineConfig({
  test: { testTimeout: 30_000, hookTimeout: 30_000, globalSetup: ["test/global-setup.ts"], setupFiles: ["test/profile-guard.ts"], env: { OB_PLUGIN_ROOT: join(import.meta.dirname, "../../plugins/ouroboros"), OB_CLAUDE_BIN: "/nonexistent/claude", OB_SELF: "/nonexistent/ob" } },
});
