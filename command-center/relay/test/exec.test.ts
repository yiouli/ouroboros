import { describe, expect, it } from "vitest";
import { realExec } from "../src/setup/context.js";

describe("realExec", () => {
  it("answers, rather than crashing the command, when the child exits before reading its input", async () => {
    const input = "x".repeat(4 * 1024 * 1024);
    for (let i = 0; i < 5; i++) {
      expect(await realExec(process.execPath, ["-e", "process.exit(0)"], { input })).toMatchObject({ code: 0 });
    }
  });
});
