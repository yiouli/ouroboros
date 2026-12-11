import { describe, expect, test } from "vitest";
import { reportEveryMs, startEventLoopMonitor } from "./eventLoopMonitor.ts";

/** Holds the event loop for `ms` milliseconds. */
const block = (ms: number) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // busy
  }
};

describe("eventLoopMonitor (design §6.6)", () => {
  test("reports every CC_EVENT_LOOP_REPORT_MS milliseconds when set, and every minute otherwise", () => {
    expect(reportEveryMs("1000")).toBe(1000);
    expect(reportEveryMs(undefined)).toBe(60_000);
    expect(reportEveryMs("soon")).toBe(60_000);
    expect(reportEveryMs("0")).toBe(60_000);
  });

  test("warns when the longest delay passes 100 ms", async () => {
    const reports: { level: string; message: string }[] = [];
    const stop = startEventLoopMonitor((level, message) => reports.push({ level, message }), 1000);
    // The histogram samples on a timer: let it start before holding the loop.
    await new Promise((resolve) => setTimeout(resolve, 50));
    block(150);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    stop();
    const report = reports.find((r) => /max \d+(\.\d+)? ms/.test(r.message));
    expect(report?.level).toBe("warning");
    expect(Number(/max (\d+(?:\.\d+)?) ms/.exec(report?.message ?? "")?.[1])).toBeGreaterThan(100);
  });
});
