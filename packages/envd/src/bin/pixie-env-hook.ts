#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { defaultStateDir } from "../config.js";
import { statePaths } from "../paths.js";
import { runHook, type HookEvent } from "../hooks/hook.js";
import { EnvdClient } from "../protocol/ipc.js";

const EVENTS: HookEvent[] = ["session-start", "post-tool-use", "stop", "session-end"];

async function main(): Promise<void> {
  const event = process.argv[2] as HookEvent;
  if (!EVENTS.includes(event)) throw new Error(`usage: pixie-env-hook ${EVENTS.join("|")}`);
  let raw = "";
  for await (const c of process.stdin) raw += c;
  const input = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
  const paths = statePaths(defaultStateDir());
  let out = "";
  try {
    const token = process.env.PIXIE_ENV_TOKEN ?? readFileSync(paths.cliToken, "utf8").trim();
    const client = await EnvdClient.connect(paths.socket, token, "hook");
    try {
      out = await runHook(event, input, (m, p) => client.call(m, p), process.env);
    } finally {
      client.close();
    }
  } catch {
    // envd unreachable: hooks never block the session.
  }
  if (out) process.stdout.write(out + "\n");
}

main().catch((err) => {
  process.stderr.write(`pixie-env-hook: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(0);
});
