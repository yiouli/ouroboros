/** What ends the service: the stop signals, and an error nothing caught. */
const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT", "SIGTSTP"] as const;
const ERRORS = ["uncaughtException", "unhandledRejection"] as const;

/**
 * Runs `stop` once, on the first signal or uncaught error, and exits when it finishes. A later
 * signal waits for the same stop instead of ending the process: under systemd the service gets
 * systemd's SIGTERM, then the launcher forwards that one and the chat tool's own SIGINT, all within a
 * moment, and a stop cut short leaves every status line saying active (the command center design, §12).
 */
const report = (error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode ??= 1;
};

export const onShutdown = (stop: () => Promise<void>): void => {
  let stopping: Promise<void> | undefined;
  const run = () => {
    stopping ??= stop()
      .catch(report)
      .finally(() => process.exit());
  };
  for (const signal of SIGNALS) process.on(signal, run);
  for (const event of ERRORS)
    process.on(event, (error: unknown) => {
      report(error);
      run();
    });
};
