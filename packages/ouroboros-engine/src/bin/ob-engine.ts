#!/usr/bin/env node
/**
 * ob-engine: the ouroboros engine's CLI, bundled into the ob plugin as bin/ob-engine.
 * Run directly it is the CLI. Imported as a module it exports the plugin-session driver, so the
 * plugin's tests reuse one copy of it.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONTEXT_USAGE, contextCli } from "../graph/cli.js";
import { EVAL_USAGE, evalCli } from "../evals/cli.js";
import { ENGINE_VERSION } from "../version.js";

export { claudeBin, drive, lanesRunning, pluginTargets, questionAnswering, runPluginTarget, summarize } from "../evals/plugin-session.js";
export { ENGINE_VERSION } from "../version.js";

const USAGE = `usage: ob-engine <eval|context|--version> ...
${EVAL_USAGE}
${CONTEXT_USAGE}
       ob-engine --version`;

export async function main(argv: string[]): Promise<number> {
  const [group, ...rest] = argv;
  const io = { out: (s: string) => process.stdout.write(`${s}\n`), err: (s: string) => process.stderr.write(`${s}\n`) };
  if (group === "--version" || group === "version") { io.out(`ob-engine ${ENGINE_VERSION}`); return 0; }
  if (group === "eval") return evalCli(rest, io);
  if (group === "context") return contextCli(rest, io);
  io.err(USAGE);
  return 64;
}

const invoked = (() => { try { return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (invoked) {
  void main(process.argv.slice(2)).then((code) => { if (code >= 0) process.exitCode = code; });
}
