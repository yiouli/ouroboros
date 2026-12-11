/**
 * `ob hook practices` (docs/ouroboros/design.yaml, details / The practices, implementation.md §8, §10.1): prints guidance/practices.md
 * as the session's additional context when it starts, resumes, is cleared or compacted, and on the
 * first turn of an agent it starts, so every agent in a project set up for ob has the practices
 * whole, whatever it was asked to do.
 *
 * After the practices it prints the reader's description, so every writer knows who reads it
 * (docs/writing-style). A subagent gets no output style, so on SubagentStart it also prints the
 * writing standard's core block, read from standard.md at run time.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pluginRoot } from "./mcpconfig.js";
import { readerOf, renderReader } from "./prose.js";

export interface PracticesResult { code: 0; stdout?: string }

const EVENTS = new Set(["SessionStart", "SubagentStart"]);
/** ob's margin below the 10,000 characters past which Claude Code shows a hook's output only as a preview. */
export const PRACTICES_MAX = 8000;

/** The practices text, or "" when the plugin has none. */
export function practicesText(root = pluginRoot()): string {
  const file = join(root, "guidance", "practices.md");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** The writing standard's core block: its rules, one line each, and the order a problem is answered in. */
export function coreBlock(root = pluginRoot()): string {
  const file = join(root, "guidance", "writing", "standard.md");
  if (!existsSync(file)) return "";
  const s = readFileSync(file, "utf8");
  const a = s.indexOf("<!-- core -->");
  const b = s.indexOf("<!-- /core -->");
  return a >= 0 && b > a ? s.slice(a + "<!-- core -->".length, b).trim() : "";
}

/** The reader's description without their corrections, which only the outside reader is shown. */
function readerText(): string {
  try { return renderReader(readerOf("owner"), { corrections: false }); } catch { return ""; }
}

export function practicesHook(p: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env, text = practicesText, core = coreBlock, reader = readerText): PracticesResult {
  const event = typeof p.hook_event_name === "string" ? p.hook_event_name : "";
  if (env.OB_PRACTICES === "off" || !EVENTS.has(event)) return { code: 0 };
  const practices = text();
  if (!practices.trim()) return { code: 0 };
  let context = practices;
  const standard = event === "SubagentStart" ? core() : "";
  if (standard) context += `\n# How to write for a person\n\nob's writing standard, in short:\n\n${standard}\n`;
  const who = reader();
  if (who) {
    const head = "\n# Who reads what you write\n\n";
    const room = PRACTICES_MAX - context.length - head.length - 2;
    if (room > 200) context += `${head}${who.length > room ? `${who.slice(0, room - 3).trimEnd()}...` : who}\n`;
  }
  return { code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }) };
}
