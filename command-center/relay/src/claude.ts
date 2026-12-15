import { existsSync, statSync } from "node:fs";
import { delimiter, extname, join } from "node:path";

/** Chat tokens, under every name the launcher sets them; the service removes them before it runs anything. */
export const CHAT_TOKEN_VARS = ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN", "SLACK_CLI_XAPP", "SLACK_CLI_XOXB", "DISCORD_BOT_TOKEN"];

/** The prefixes of the chat tools' variables, none of which a session gets, token or not. */
export const CHAT_VAR_PREFIXES = ["SLACK_", "DISCORD_"];

export interface ClaudeCommand {
  command: string;
  shell: boolean;
}

/**
 * Finds the Claude Code executable: `configured` when set, else `claude` on PATH. On Windows the
 * native installer provides `claude.exe` and the npm install a `claude.cmd` shim (the command center design, §13).
 */
export function resolveClaude(configured?: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): ClaudeCommand {
  const isShim = (p: string) => platform === "win32" && [".cmd", ".bat"].includes(extname(p).toLowerCase());
  if (configured) {
    if (!isFile(configured)) throw new Error(`sessions.claude_path: ${configured} does not exist`);
    return { command: configured, shell: isShim(configured) };
  }
  const exts = platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  for (const dir of (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, `claude${ext.toLowerCase()}`);
      if (isFile(p)) return { command: p, shell: isShim(p) };
    }
  }
  throw new Error("claude was not found on PATH; install Claude Code or set sessions.claude_path");
}

function isFile(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}
