import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SetupContext } from "./context.js";
import { SetupFailure } from "./result.js";

/** What `setup supervisor` was asked to write; an absent key is left as the file has it. */
export interface SupervisorRequest {
  morningSummary?: string;
  enabled?: string;
  ob?: string;
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const executable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** `text` with `key` set to `value`: its line rewritten in place, or a line added at the end. */
const setKey = (text: string, key: string, value: string) => {
  const line = `${key}: ${value}`;
  const re = new RegExp(`^${key}:.*$`, "m");
  // A function, so a `$` in the value is written as it is rather than read as a replacement pattern.
  if (re.test(text)) return text.replace(re, () => line);
  return `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`;
};

/**
 * `command-center setup supervisor`: writes the keys asked for into `<state dir>/supervisor.yaml`, keeping
 * every other line, and prints the file as it now stands (supervisor design, "Settings"). Without `--ob`, it
 * writes the `ob` its caller runs, the current plugin's, so the service finds work records with the current ob.
 */
export function supervisorSettings(ctx: SetupContext, req: SupervisorRequest) {
  if (req.morningSummary !== undefined && req.morningSummary !== "off" && !TIME.test(req.morningSummary))
    throw new SetupFailure("invalid_input", `--morning-summary: expected HH:MM or off, got "${req.morningSummary}"`);
  if (req.enabled !== undefined && req.enabled !== "true" && req.enabled !== "false")
    throw new SetupFailure("invalid_input", `--enabled: expected true or false, got "${req.enabled}"`);
  if (req.ob !== undefined && req.ob.trim() === "") throw new SetupFailure("invalid_input", "--ob: expected the path of the ob command");
  if (req.ob !== undefined && !executable(req.ob)) throw new SetupFailure("invalid_input", `--ob: ${req.ob} is not an executable file`);

  const path = join(ctx.stateDir, "supervisor.yaml");
  const before = existsSync(path) ? readFileSync(path, "utf8") : "";
  let text = before;
  const warnings: string[] = [];
  if (req.morningSummary !== undefined) text = setKey(text, "morning_summary", JSON.stringify(req.morningSummary));
  if (req.enabled !== undefined) text = setKey(text, "enabled", req.enabled);
  // Without --ob the supervisor runs the ob beside the command center, so nothing is written (supervisor design, Settings).
  if (req.ob !== undefined) text = setKey(text, "ob", req.ob);
  if (text !== before) {
    mkdirSync(ctx.stateDir, { recursive: true });
    writeFileSync(path, text);
  }
  return { path, file: text, changed: text !== before, ...(warnings.length ? { warnings } : {}) };
}
