// What the runner starts on its own machine beside each running case, and stops when the case ends: the broker that
// lets the case launch its project's environments (environment/broker.mjs), for a mode that has an ob setup.
// Each broker is a process of its own, since the runner stands still while it waits for a reply of the hosted service.
import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBroker } from "../environment/broker.mjs";

const SELF = fileURLToPath(import.meta.url), BENCH = join(dirname(SELF), "..");

/** pass: the options the case's driver gets. Resolves with stop(), or null when the case needs nothing here. */
export async function beside(c, { env, pass, say }) {
  const mode = pass[pass.indexOf("--mode") + 1];
  if (!pass.includes("--mode") || !JSON.parse(readFileSync(join(BENCH, "modes.json"), "utf8"))[mode]?.profile) return null;
  const child = fork(SELF, [JSON.stringify(c), env]);
  const ended = new Promise((r) => child.on("exit", (code) => { say(`${c.id}: broker ended (${code})`); r(); }));
  child.on("message", (m) => say(`${c.id}: ${m}`));
  return async () => { if (child.connected) child.send("stop"); await ended; };
}

if (process.argv[1] === SELF) {
  const c = JSON.parse(process.argv[2]);
  // A runner that is gone may have its cases taken over by another (--attach), so their environments stay.
  process.on("disconnect", () => process.exit(0));
  const started = startBroker({ c, box: process.argv[3], state: `/work/${c.id}/home/.pixie-env`, log: (m) => process.connected && process.send(m) });
  process.on("message", async () => { await (await started)(); process.exit(0); });
}
