import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, watchFile } from "node:fs";
import { defaultConfigPath, defaultStateDir, loadSettings, slackSettings, statePaths } from "./config.js";
import { runHook } from "./launch/hooks.js";
import { manifestYaml } from "./launch/manifest.js";
import { runInteractiveSetup, runSetup } from "./setup/index.js";

const USAGE = `usage: command-center <command>

  setup [<step>]          set the command center up on this machine and in a folder (\`command-center setup help\`)
  doctor                  say why the command center isn't running: service, Slack CLI login, its Slack side, log
  manifest                print the Slack app manifest as YAML, for a manual setup
  logs [-f]               print the launcher's log
  hook <name>             the Slack CLI's launch hooks (get-manifest, start), and \`target\` and \`failed\` for the service

Settings: ${defaultConfigPath()} (override with PIXIE_RELAY_CONFIG)`;

const LOG_TAIL_LINES = 200;

export async function runCli(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write(USAGE + "\n");
    return cmd ? 0 : 1;
  }
  if (cmd === "manifest") {
    let appName: string | undefined;
    try {
      appName = slackSettings(loadSettings().config).app_name;
    } catch {
      appName = undefined; // no settings yet: the manual setup prints the manifest before writing them
    }
    process.stdout.write(manifestYaml({ appName }));
    return 0;
  }
  if (cmd === "hook") return runHook(args[0], undefined, args.slice(1));
  if (cmd === "doctor") return runSetup(["doctor", ...args]);
  if (cmd === "setup") {
    const step = args[0];
    if (!step || step.startsWith("--")) {
      if (args.includes("--json")) {
        process.stderr.write("command-center setup: --json needs a step (command-center setup help)\n");
        return 1;
      }
      return runInteractiveSetup(args);
    }
    return runSetup(args);
  }
  if (cmd === "logs") {
    const file = statePaths(defaultStateDir()).log;
    if (!existsSync(file)) {
      process.stderr.write(`no log at ${file}\n`);
      return 1;
    }
    return tail(file, args.includes("-f"));
  }
  process.stderr.write(USAGE + "\n");
  return 1;
}

/** Prints the last lines of a file and, with `follow`, what is appended after. Plain Node, so it works on every platform. */
async function tail(file: string, follow: boolean): Promise<number> {
  const text = readFileSync(file, "utf8");
  process.stdout.write(text.split("\n").slice(-LOG_TAIL_LINES - 1).join("\n"));
  if (!follow) return 0;
  let pos = statSync(file).size;
  watchFile(file, { interval: 500 }, (cur) => {
    if (cur.size < pos) pos = 0; // rotated or truncated
    if (cur.size === pos) return;
    const fd = openSync(file, "r");
    const buf = Buffer.alloc(cur.size - pos);
    readSync(fd, buf, 0, buf.length, pos);
    closeSync(fd);
    pos = cur.size;
    process.stdout.write(buf);
  });
  return await new Promise<number>(() => {});
}
