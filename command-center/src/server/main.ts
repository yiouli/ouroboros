#!/usr/bin/env node
import { Command } from "commander";
import { Effect } from "effect";
import packageJson from "../../package.json" with { type: "json" };
import { type ChatLaunch, loadChatLaunch } from "./core/chat/chatLaunch.ts";
import type { CliOptions } from "./core/platform/services/CcvOptionsService.ts";
import { checkDeprecatedEnvs } from "./core/platform/services/DeprecatedEnvDetector.ts";
import { chooseIndexDir } from "./lib/db/indexDir.ts";
import { checkNodeVersion } from "./nodeVersionCheck.ts";
import { startServer } from "./startServer.ts";

checkNodeVersion();

const program = new Command();

program.name(packageJson.name).version(packageJson.version).description(packageJson.description);

// start server
program
  .option("-p, --port <port>", "port to listen on")
  .option("-h, --hostname <hostname>", "hostname to listen on")
  .option("-v, --verbose", "enable verbose debug logging")
  .option("-P, --password <password>", "password to authenticate")
  .option("-e, --executable <executable>", "path to claude code executable")
  .option("--claude-dir <claude-dir>", "path to claude directory")
  .option("--terminal-disabled", "disable the in-app terminal panel when enabled")
  .option("--terminal-shell <path>", "shell executable for terminal sessions")
  .option("--terminal-unrestricted", "disable restricted shell flags for bash sessions")
  .option("--api-only", "run in API-only mode without Web UI")
  .option("--base-path <path>", "URL base path to serve the app under")
  .option(
    "--settings <path>",
    "the command center's settings (default: PIXIE_RELAY_CONFIG, then ~/.pixie-relay/config.yaml)",
  )
  .action(async (options: CliOptions) => {
    // Check for deprecated environment variables and show migration guide
    await Effect.runPromise(checkDeprecatedEnvs);

    // Before any service opens the index, so it opens the one in this service's state folder.
    chooseIndexDir(options.settings);
    // Read before the server starts anything, so no session or terminal inherits the chat tokens.
    await startServer(options, readChatLaunch(options.settings));
  });

/** No settings or tokens: the web app serves without its chat side, and says why. */
const readChatLaunch = (configPath: string | undefined): ChatLaunch | undefined => {
  try {
    return loadChatLaunch(configPath);
  } catch (error) {
    process.stderr.write(`Serving without the chat: ${String(error)}\n`);
    return undefined;
  }
};

/* Other Commands Here */

const main = async () => {
  await program.parseAsync(process.argv);
};

main().catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`);
  process.exit(1);
});
