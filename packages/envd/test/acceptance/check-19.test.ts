/** Acceptance check 19 (design section 16, G4): what one session costs the developer's machine. */
import { describe, expect, it } from "vitest";
import { RUN, startMachine, startSession } from "./claude-session.js";

describe.skipIf(!RUN)("check 19: a session's envd processes (PIXIE_ENV_E2E_DOCKER=1 PIXIE_ENV_E2E_CLAUDE=1)", () => {
  it("costs at most 150 MB of envd processes per session: the tools are served by envd itself", async () => {
    const m = await startMachine();
    const s = startSession(m, m.worktree("check19"));
    try {
      await s.ask("Call the env_status tool once and reply with its phase.");
      const used = s.envdMemoryMb();
      process.stderr.write(`check 19: a session's envd processes use ${used.toFixed(0)} MB\n`);
      expect(used).toBeLessThanOrEqual(150);
    } finally {
      await s.close();
      await m.stop();
    }
  }, 900_000);
});
