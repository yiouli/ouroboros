// What the runner starts on its own machine beside each running case, and stops when the case ends: the broker that
// lets the case launch its project's environments (environment/broker.mjs), for a mode that has an ob setup.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBroker } from "../environment/broker.mjs";

const BENCH = join(dirname(fileURLToPath(import.meta.url)), "..");

/** pass: the options the case's driver gets. Resolves with stop(), or null when the case needs nothing here. */
export async function beside(c, { env, pass, say }) {
  const mode = pass[pass.indexOf("--mode") + 1];
  if (!pass.includes("--mode") || !JSON.parse(readFileSync(join(BENCH, "modes.json"), "utf8"))[mode]?.profile) return null;
  return startBroker({ c, box: env, state: `/work/${c.id}/home/.pixie-env`, log: (m) => say(`${c.id}: ${m}`) });
}
