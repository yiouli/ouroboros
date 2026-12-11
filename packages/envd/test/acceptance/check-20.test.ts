/** Acceptance check 20 (design section 16, G2, G4): two sessions share one MCP endpoint, each on its own worktree. */
import { describe, expect, it } from "vitest";
import { RUN, startMachine, startSession } from "./claude-session.js";

describe.skipIf(!RUN)("check 20: two worktrees, one endpoint (PIXIE_ENV_E2E_DOCKER=1 PIXIE_ENV_E2E_CLAUDE=1)", () => {
  it("brings each session's own env up through the one shared endpoint", async () => {
    const m = await startMachine();
    try {
      for (const name of ["check20a", "check20b"]) {
        const wt = m.worktree(name);
        const s = startSession(m, wt);
        try {
          await s.ask("Call the env_up tool once with no arguments and reply with its phase.");
          const status = await s.ask("Call the env_status tool once with no arguments and reply with only the env id it returns.");
          expect(status.toolResults.join("")).toContain(await m.envId(wt));
        } finally {
          await s.close();
        }
      }
    } finally {
      await m.stop();
    }
  }, 1_800_000);
});
