// The checks of the files a browser run leaves (docs/ouroboros/implementation.md, section 12.6):
// a clip's size, length, holds, longest still, end frame and on-screen answer; a trace's time and
// contents; a screenshot's time and whether it shows anything. The stills come from ffmpeg's frame
// differences, as the proof skill's check-dwells.sh measured them, so the clip tests make real
// clips with ffmpeg and run only where an ffmpeg with those filters is installed.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { clipChecks, DEFAULT_CLIP_RULES, findFfmpeg, screenshotChecks, stillsOf, traceChecks, type CheckInput, type ClipFacts, type StepRecord } from "../src/index.js";

const ffmpeg = findFfmpeg();
const scratch = () => mkdtempSync(join(tmpdir(), "media-"));
const names = (checks: { name: string; ok: boolean }[]) => checks.map((c) => [c.name, c.ok]);

/**
 * Makes a clip from ffmpeg's test pattern: a second of motion, `still` seconds of one frozen frame,
 * a second of motion again, and `end` seconds of its last frame held, as a run's end hold holds it.
 */
function clip(dir: string, still: number, end = 0): string {
  const out = join(dir, "clip.webm");
  const frozen = (secs: number, label: string) => `testsrc2=size=640x360:rate=25:duration=1,trim=start_frame=24,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${secs - 0.04}[${label}]`;
  const parts = ["testsrc2=size=640x360:rate=25:duration=1[a]", frozen(still, "b"), "testsrc2=size=640x360:rate=25:duration=1[c]", ...(end > 0 ? [frozen(end, "d")] : [])];
  const graph = `${parts.join(";")};[a][b][c]${end > 0 ? "[d]concat=n=4" : "concat=n=3"}:v=1:a=0[v]`;
  execFileSync(ffmpeg!, ["-v", "error", "-filter_complex", graph, "-map", "[v]", "-c:v", "libvpx", "-b:v", "1M", "-y", out]);
  return out;
}

const input = (dir: string, path: string, facts: Partial<ClipFacts>, steps: StepRecord[] = []): CheckInput => ({
  dir, entry: { kind: "clip", path, publish: true, origin: "written" }, steps, startedMs: 0, finishedMs: Date.now() + 1000,
  clip: { path, rules: { ...DEFAULT_CLIP_RULES, minBytes: 1000 }, startMs: 0, endMs: 0, actions: 0, endHoldMs: 2500, claimOnScreen: false, ...facts },
});

// Each of these tests runs ffmpeg over a clip several times. Idle that takes about 1 s; on this
// shared machine at a load average near 21 one took 5.6 s, past vitest's 5 s default.
const FFMPEG_MS = 30_000;

describe("the stills of a clip", () => {
  it("are the stretches between frames that moved, with the clip's end closing the last", () => {
    const series = [{ t: 0.04, changed: 0 }, { t: 0.08, changed: 500 }, { t: 3.5, changed: 900 }, { t: 3.54, changed: 10 }, { t: 9.0, changed: 0 }];
    expect(stillsOf(series, 9.0, 24)).toEqual([{ at: 0, for: 0.08 }, { at: 0.08, for: 3.42 }, { at: 3.5, for: 5.5 }]);
  });
});

describe.skipIf(!ffmpeg)("the clip checks", { timeout: FFMPEG_MS }, () => {
  it("fail max-hold on a clip with a 12-second still in it", () => {
    const dir = scratch();
    // The page took one action, its last assertion held as the motion stopped at 14 s, and the end state held 3 s more.
    clip(dir, 12, 3);
    const checks = clipChecks(input(dir, "clip.webm", { actions: 1, endMs: 17_000, lastAssertionMs: 14_000 }));
    const max = checks.find((c) => c.name === "max-hold")!;
    expect(max.ok).toBe(false);
    expect(max.detail).toMatch(/a still of 12\.0 s at 1\.0 s, longer than the 5\.0 s/);
    // The other checks still hold: the clip is as long as the page was open, its one action has its hold, and the end state shows.
    expect(names(checks)).toEqual([["size", true], ["length", true], ["holds", true], ["max-hold", false], ["end-frame", true], ["on-screen", true]]);
  });

  it("pass a clip whose every action is followed by a hold no longer than the longest allowed", () => {
    const dir = scratch();
    clip(dir, 3.5);
    const checks = clipChecks(input(dir, "clip.webm", { actions: 1, endMs: 5_500 }));
    expect(names(checks)).toEqual([["size", true], ["length", true], ["holds", true], ["max-hold", true], ["end-frame", true], ["on-screen", true]]);
  });

  it("fail holds when there are fewer holds than actions, and length when the clip is far shorter than the run", () => {
    const dir = scratch();
    clip(dir, 3.5);
    const checks = clipChecks(input(dir, "clip.webm", { actions: 3, endMs: 20_000 }));
    expect(checks.find((c) => c.name === "holds")).toMatchObject({ ok: false, detail: expect.stringMatching(/1 hold of at least 2\.7 s for 3 actions/) });
    expect(checks.find((c) => c.name === "length")).toMatchObject({ ok: false, detail: expect.stringMatching(/lasts 5\.\d s, and the page was open for 20\.0 s/) });
  });

  it("fail size on a clip under the smallest real clip, end-frame when the clip ends before the last assertion has shown, and on-screen when the judge says no", () => {
    const dir = scratch();
    clip(dir, 3.5);
    const facts: Partial<ClipFacts> = { actions: 1, endMs: 5_500, lastAssertionMs: 5_000, claimOnScreen: true, onScreen: { verdict: "no", why: "the frames show only the sign-in page" }, rules: { ...DEFAULT_CLIP_RULES, minBytes: 10_000_000 } };
    const checks = clipChecks(input(dir, "clip.webm", facts));
    expect(names(checks)).toEqual([["size", false], ["length", true], ["holds", true], ["max-hold", true], ["end-frame", false], ["on-screen", false]]);
    expect(checks.find((c) => c.name === "end-frame")!.detail).toMatch(/1\.5 s before the end .* before the last assertion held/);
    expect(checks.find((c) => c.name === "on-screen")!.detail).toMatch(/the frames show only the sign-in page/);
  });

  it("fail every check that reads the frames when no ffmpeg with the filters is found, since nothing was measured", () => {
    const dir = scratch();
    clip(dir, 3.5);
    const checks = clipChecks(input(dir, "clip.webm", { actions: 1, endMs: 5_500, rules: { ...DEFAULT_CLIP_RULES, minBytes: 1000, ffmpeg: join(dir, "no-ffmpeg") } }));
    expect(names(checks)).toEqual([["size", true], ["length", false], ["holds", false], ["max-hold", false], ["end-frame", true], ["on-screen", true]]);
    expect(checks.find((c) => c.name === "holds")!.detail).toMatch(/no ffmpeg with the tblend, signalstats and metadata filters/);
  });
});

describe.skipIf(!ffmpeg)("the screenshot checks", { timeout: FFMPEG_MS }, () => {
  const png = (dir: string, name: string, source: string) => { execFileSync(ffmpeg!, ["-v", "error", "-f", "lavfi", "-i", source, "-frames:v", "1", "-y", join(dir, name)]); return name; };
  const shot = (dir: string, path: string, steps: StepRecord[], startedMs = 0): CheckInput => ({ dir, entry: { kind: "screenshot", path, publish: true, origin: "written" }, steps, startedMs, finishedMs: Date.now() + 1000 });
  const held = (at: number): StepRecord => ({ id: "expect-1", role: "expectation", status: "ok", at: new Date(at).toISOString(), tookMs: 10 });

  it("pass a screenshot taken after an assertion held that shows more than one color", () => {
    const dir = scratch();
    const name = png(dir, "shot.png", "testsrc2=size=320x200");
    expect(names(screenshotChecks(shot(dir, name, [held(Date.now() - 5000)])))).toEqual([["during-step", true], ["not-blank", true]]);
  });

  it("fail not-blank on a screenshot of one color, and during-step on one taken before any assertion held", () => {
    const dir = scratch();
    const name = png(dir, "blank.png", "color=c=white:size=320x200");
    const checks = screenshotChecks(shot(dir, name, [held(Date.now() + 60_000)]));
    expect(names(checks)).toEqual([["during-step", false], ["not-blank", false]]);
    expect(checks[1]!.detail).toMatch(/one color covers 100% of blank\.png/);
  });
});

describe("the trace checks", () => {
  const trace = (dir: string, path: string, origin: "written" | "adopted", sourceMtimeMs?: number): CheckInput => ({ dir, entry: { kind: "trace", path, publish: true, origin, ...(sourceMtimeMs !== undefined ? { sourceMtimeMs } : {}) }, steps: [], startedMs: Date.now() - 1000, finishedMs: Date.now() + 1000 });

  it("pass a zip written during the run that holds a Playwright trace", () => {
    const dir = scratch();
    writeFileSync(join(dir, "trace.zip"), Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.from("....0-trace.trace....0-trace.network....")]));
    expect(names(traceChecks(trace(dir, "trace.zip", "adopted", Date.now())))).toEqual([["written", true], ["readable", true]]);
  });

  it("fail a trace from before the run, and one that is not a zip of a trace", () => {
    const dir = scratch();
    writeFileSync(join(dir, "trace.zip"), "not a zip");
    utimesSync(join(dir, "trace.zip"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    const checks = traceChecks(trace(dir, "trace.zip", "adopted", new Date(2020, 0, 1).getTime()));
    expect(names(checks)).toEqual([["written", false], ["readable", false]]);
  });
});

describe.skipIf(!ffmpeg)("finding an ffmpeg", () => {
  it("falls back to Playwright's ffmpeg in a browsers folder whose name holds a quote, reading the folder without a shell", () => {
    const browsers = join(scratch(), `brow"sers`);
    mkdirSync(join(browsers, "ffmpeg-1011"), { recursive: true });
    const real = execFileSync("sh", ["-c", `command -v ${ffmpeg}`], { encoding: "utf8" }).trim();
    symlinkSync(real, join(browsers, "ffmpeg-1011", "ffmpeg-linux"));
    const saved = { PATH: process.env.PATH, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH };
    try {
      process.env.PATH = "";
      process.env.PLAYWRIGHT_BROWSERS_PATH = browsers;
      expect(findFfmpeg()).toBe(join(browsers, "ffmpeg-1011", "ffmpeg-linux"));
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.PLAYWRIGHT_BROWSERS_PATH === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH; else process.env.PLAYWRIGHT_BROWSERS_PATH = saved.PLAYWRIGHT_BROWSERS_PATH;
    }
  });
});
