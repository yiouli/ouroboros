import { monitorEventLoopDelay } from "node:perf_hooks";
import { Effect } from "effect";

/** The longest event-loop delay above which the viewer warns (design §6.6). */
const WARN_MAX_MS = 100;
const MINUTE_MS = 60_000;

/** How often to report: `CC_EVENT_LOOP_REPORT_MS` when it is a positive number, else a minute. */
export const reportEveryMs = (setting: string | undefined): number => {
  const ms = Number(setting);
  return Number.isFinite(ms) && ms > 0 ? ms : MINUTE_MS;
};

const logReport = (level: "info" | "warning", message: string) =>
  Effect.runFork(level === "warning" ? Effect.logWarning(message) : Effect.logInfo(message));

/**
 * Logs the event loop's delay every minute, or every `CC_EVENT_LOOP_REPORT_MS` milliseconds, and
 * warns when its longest delay passes 100 ms: one loop held that long can drop the relay's Slack
 * connection. Returns the stop function.
 */
export const startEventLoopMonitor = (
  report: (level: "info" | "warning", message: string) => void = logReport,
  // oxlint-disable-next-line node/no-process-env -- configuration boundary
  everyMs: number = reportEveryMs(process.env.CC_EVENT_LOOP_REPORT_MS),
): (() => void) => {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const span = everyMs === MINUTE_MS ? "minute" : `${everyMs} ms`;
  const timer = setInterval(() => {
    const p99 = histogram.percentile(99) / 1e6;
    const max = histogram.max / 1e6;
    const message = `[EventLoop] delay p99 ${p99.toFixed(1)} ms, max ${max.toFixed(1)} ms over the last ${span}`;
    report(max > WARN_MAX_MS ? "warning" : "info", message);
    histogram.reset();
  }, everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    histogram.disable();
  };
};
