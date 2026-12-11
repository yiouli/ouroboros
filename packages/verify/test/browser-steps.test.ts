// When a browser run's clip starts. Chromium records nothing until the page first paints, so a clip
// begins when the first navigation has drawn the page, not when the page fixture opened it; under
// load that gap is seconds long, and a clip measured from the fixture reads as too short.
import { appendFileSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { clipStart, framesCame, holdModule, RECORDING_STARTED } from "../src/index.js";

const step = (title: string, start: number, ms: number, where = "body", category = "pw:api") => ({ ev: "step" as const, test: "t", title, category, where, start, ms });

describe("the start of a browser run's clip", () => {
  it("is the end of the first action, less the pause after it, when the first step of the test is an action", () => {
    const lines = [step("Create page", 1_000, 30, "hook", "pw:api"), step('Navigate to "/"', 2_000, 5_600), step("Click getByRole('button')", 7_600, 3_600)];
    // The navigation took 2.1 s to draw the page, then paused 3.5 s.
    expect(clipStart(lines, 3_500)).toBe(4_100);
  });

  it("is the page's creation when the test takes no action, and the first step's start when its first step is an assertion", () => {
    expect(clipStart([step("Create page", 1_000, 30, "hook")], 3_500)).toBe(1_000);
    expect(clipStart([step("Create page", 1_000, 30, "hook"), step("Expect \"toHaveText\"", 1_500, 20, "body", "expect")], 3_500)).toBe(1_500);
  });

  it("is the end of the wait for the recording to start, when the run waited for it", () => {
    const lines = [step("Create page", 1_000, 30, "hook"), step(RECORDING_STARTED, 1_100, 2_400, "hook", "test.step"), step('Navigate to "/"', 3_600, 3_700)];
    expect(clipStart(lines, 3_500)).toBe(3_500);
  });
});

// Under load Chromium sends the recorder its first frame late. The runner's wait for the recording
// therefore lasts until the recorder's file holds a frame, so the clip never misses the first action.
describe("the wait for the recording to start", () => {
  const sizeOf = (file: string) => () => { try { return statSync(file).size; } catch { return 0; } };

  it("lasts until the recorder's file holds something, however late that is", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "frames-")), "clip.webm");
    const started = Date.now();
    setTimeout(() => writeFileSync(file, ""), 300);
    setTimeout(() => appendFileSync(file, "first frame"), 1_500);
    expect(await framesCame(sizeOf(file), 10_000, 20)).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_450);
  });

  it("gives up at its limit when no frame comes, and says so", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "frames-")), "clip.webm");
    const started = Date.now();
    expect(await framesCame(sizeOf(file), 400, 20)).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(380);
  });

  it("is what the generated hook runs on the page's video file before its blank second", () => {
    const hook = holdModule("/pw/test.mjs", 3_000);
    const step = hook.slice(hook.indexOf(RECORDING_STARTED));
    expect(step).toContain("page.video().path()");
    expect(step.indexOf("page.video().path()")).toBeLessThan(step.indexOf("framesCame("));
    expect(step.indexOf("framesCame(")).toBeLessThan(step.indexOf("waitForTimeout"));
    expect(hook).toContain(`const framesCame = ${framesCame.toString()};`);
  });
});
