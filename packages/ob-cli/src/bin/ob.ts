#!/usr/bin/env node
import { browserCheck, browserLogin, browserMcp, playwrightModule, PLAYWRIGHT_MCP, testChannel, testStateFile, type BrowserProfile } from "../browser.js";
import { run } from "../cli.js";
import { contextMcp } from "../context-mcp.js";
import { workMcp } from "../work-mcp.js";

// A reader that closes the pipe early (`ob ... | head`) is not an error.
process.stdout.on("error", (e: NodeJS.ErrnoException) => { if (e.code === "EPIPE") process.exit(0); throw e; });
const argv = process.argv.slice(2);
// work-mcp, context-mcp and browser-mcp keep running as MCP servers, so they bypass the one-shot main().
if (argv[0] === "work-mcp") workMcp();
else if (argv[0] === "context-mcp") contextMcp();
else if (argv[0] === "browser-mcp") {
  const profile = profileArg(argv.slice(1));
  if (profile && argv.length === 3) browserMcp(profile);
  else { process.stderr.write("usage: ob browser-mcp --profile <vendor|test>\n"); process.exitCode = 64; }
}
// browser-login waits for a person to close a headed browser, so it runs outside main() too.
else if (argv[0] === "browser-login") {
  const profile = argv[1] === "--profile" ? profileArg(argv.slice(1)) : "vendor";
  const url = argv[argv.length - 1]!;
  if (!profile || argv.length !== (argv[1] === "--profile" ? 4 : 2) || !/^https?:\/\//.test(url)) { process.stderr.write("usage: ob browser-login [--profile <vendor|test>] <https url>\n"); process.exitCode = 64; }
  else process.exitCode = browserLogin(url, profile);
}
else if (argv[0] === "browser-state") {
  if (argv[1] === "--profile" && argv[2] === "test" && argv.length === 3) process.stdout.write(`${testStateFile()}\n`);
  else if (argv[1] === "--profile" && argv[2] === "test" && argv[3] === "--channel" && argv.length === 4) process.stdout.write(`${testChannel()}\n`);
  else if (argv[1] === "--profile" && argv[2] === "test" && argv[3] === "--module" && argv.length === 4) {
    const dir = playwrightModule();
    if (dir) process.stdout.write(`${dir}\n`);
    else { process.stderr.write(`ob: could not fetch ${PLAYWRIGHT_MCP} with npx\n`); process.exitCode = 1; }
  }
  else { process.stderr.write("usage: ob browser-state --profile test [--channel | --module]\n"); process.exitCode = 64; }
}
else if (argv[0] === "browser-check") {
  if (argv[1] === "--profile" && argv[2] === "test" && argv.length === 4 && /^https?:\/\//.test(argv[3]!)) void browserCheck(argv[3]!).then((code) => { process.exitCode = code; });
  else { process.stderr.write("usage: ob browser-check --profile test <https url>\n"); process.exitCode = 64; }
}
else void run(argv).then((code) => { process.exitCode = code; });

function profileArg(args: string[]): BrowserProfile | undefined {
  return args[0] === "--profile" && (args[1] === "vendor" || args[1] === "test") ? args[1] : undefined;
}
