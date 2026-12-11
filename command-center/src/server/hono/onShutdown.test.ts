import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const HELPER = join(import.meta.dirname, "onShutdown.ts");

/** A process that stops through `onShutdown`, taking `stopMs` to stop and writing `done` when it has. */
const script = (done: string, stopMs: number) => `
import { onShutdown } from ${JSON.stringify(HELPER)};
import { writeFileSync } from "node:fs";
onShutdown(async () => {
  await new Promise((r) => setTimeout(r, ${stopMs}));
  writeFileSync(${JSON.stringify(done)}, "stopped");
});
setInterval(() => {}, 1000);
process.stdout.write("ready\\n");
`;

describe("onShutdown", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccv-shutdown-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("finishes the stop when more signals follow the first, as under systemd with the Slack CLI", async () => {
    const done = join(dir, "done");
    const file = join(dir, "server.mjs");
    writeFileSync(file, script(done, 400));
    const child = spawn(process.execPath, [file], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    const exited = new Promise<number | null>((resolve) =>
      child.once("exit", (code) => resolve(code)),
    );

    // systemd's SIGTERM, then the launcher forwarding it and the Slack CLI's SIGINT.
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 50));
    child.kill("SIGTERM");
    child.kill("SIGINT");

    expect(await exited).toBe(0);
    expect(existsSync(done)).toBe(true);
  });
});
