/* oxlint-disable no-restricted-imports */
/* Exception: the supervisor reads Claude Code's live-session files on its own timer, outside any Effect fiber. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Spawn, spawnClaude } from "./ai.ts";

/** How long the one-shot call that carries a nudge between sessions may take. */
const PEER_TIMEOUT_MS = 120_000;

/** What Claude Code writes for each live session in `~/.claude/sessions/<pid>.json`: the fields read here. */
const liveSessionSchema = z.object({
  pid: z.number(),
  sessionId: z.string(),
  name: z.string().optional(),
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * The name other Claude Code sessions message a live session by, from the file Claude Code keeps for
 * each running session; null when no live process runs the session.
 */
export const peerName = (sessionsDir: string, sessionId: string): string | null => {
  let files: string[];
  try {
    files = readdirSync(sessionsDir).filter((f) => f.endsWith(".json"));
  } catch {
    return null;
  }
  for (const f of files) {
    let parsed;
    try {
      parsed = liveSessionSchema.safeParse(JSON.parse(readFileSync(join(sessionsDir, f), "utf8")));
    } catch {
      continue;
    }
    if (!parsed.success || parsed.data.sessionId !== sessionId) continue;
    if (parsed.data.name !== undefined && alive(parsed.data.pid)) return parsed.data.name;
  }
  return null;
};

/** The one-shot call's instruction: send the nudge unchanged, then say whether it went. */
export const peerPrompt = (name: string, text: string): string =>
  [
    `Call the SendMessage tool once, with to set to "${name}" and message set to exactly the text between the markers, unchanged.`,
    "<<<",
    text,
    ">>>",
    "Then reply with only the word sent, or with failed and the error.",
  ].join("\n");

export type PeersDeps = {
  /** Claude Code's folder of live sessions, `~/.claude/sessions`. */
  sessionsDir: string;
  claudeCommand: () => string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  spawn?: Spawn;
};

/**
 * Sends the supervisor's nudge to a session another program runs, such as a terminal, as a message
 * between Claude Code sessions (SV-R53), through a one-shot `claude -p` that may use only
 * SendMessage. Returns null once sent, or why it wasn't.
 */
export const sendToPeer = async (
  deps: PeersDeps,
  sessionId: string,
  text: string,
): Promise<string | null> => {
  const name = peerName(deps.sessionsDir, sessionId);
  if (name === null) return "no live Claude Code session to message";
  const args = [
    "-p",
    "--model",
    "haiku",
    "--allowedTools",
    "SendMessage",
    "--output-format",
    "json",
    "--settings",
    '{"disableAllHooks":true}',
  ];
  const result = await (deps.spawn ?? spawnClaude)(deps.claudeCommand(), args, {
    cwd: deps.cwd,
    input: peerPrompt(name, text),
    timeoutMs: PEER_TIMEOUT_MS,
    ...(deps.env === undefined ? {} : { env: deps.env }),
  });
  if (result.timedOut) return "the message between sessions timed out";
  let reply = result.stderr.trim();
  try {
    const parsed = z.object({ result: z.string() }).safeParse(JSON.parse(result.stdout));
    if (parsed.success) reply = parsed.data.result.trim();
  } catch {
    // Not JSON: the reason is on stderr.
  }
  return result.code === 0 && reply === "sent" ? null : reply.slice(0, 300) || "no reply";
};
