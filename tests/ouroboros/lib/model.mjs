// One model call for a grader: a fresh `claude -p` with no tools, hooks, MCP servers
// or project files, so the prompt is all it knows. A call that keeps failing throws
// instead of returning empty text: a run with a silent gap gives a wrong number that looks right.
//
// A call may instead get read-only tools over named directories (`tools` and `dirs`), for a checker
// that reads code itself. The directories are added with --add-dir, so their CLAUDE.md is not loaded.
//
// The system prompt goes in a file, and it is the only part separate calls can share in the cache:
// an identical system prompt is read back at about a tenth of the price, while no part of the user
// message is ever reused. Callers put what stays the same across calls in the system prompt.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeBin } from "../../../plugins/ouroboros/bin/ob-engine";

export const MODEL = "claude-sonnet-5-5";
const RETRY_WAITS_MS = [10_000, 60_000];

const BLIND = ["--disable-slash-commands", "--strict-mcp-config", "--no-session-persistence", "--settings", '{"disableAllHooks":true}'];

/**
 * The tool flags: none, or `tools` = {use: "Read,Grep", allow: ["Read", "Bash(git:*)"], budgetUsd} over `dirs`,
 * with anything not allowed refused rather than asked about.
 */
export function toolArgs(tools, dirs = []) {
  if (!tools) return ["--tools", ""];
  return ["--tools", tools.use, "--allowedTools", ...tools.allow, "--permission-mode", "dontAsk", ...dirs.flatMap((d) => ["--add-dir", d]), ...(tools.budgetUsd ? ["--max-budget-usd", String(tools.budgetUsd)] : [])];
}

function once({ system, user, model, tools, dirs }) {
  return new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), "review-sim-call-"));
    const sysFile = join(dir, "system.md");
    writeFileSync(sysFile, system);
    const env = { ...process.env };
    // The sign-in token stays: where no one is logged in, such as a container, it is the call's only sign-in.
    for (const k of Object.keys(env)) if (k === "CLAUDECODE" || (k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_OAUTH_TOKEN")) delete env[k];
    const started = Date.now();
    const child = spawn(claudeBin(), ["-p", "--output-format", "json", "--model", model, "--system-prompt-file", sysFile, ...BLIND, ...toolArgs(tools, dirs)], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { rmSync(dir, { recursive: true, force: true }); reject(new Error(`could not start claude: ${e.message}`)); });
    child.stdin.end(user);
    child.on("close", (code) => {
      rmSync(dir, { recursive: true, force: true });
      try {
        const r = JSON.parse(out);
        if (r.is_error || r.subtype !== "success") throw new Error(`claude reported ${r.subtype ?? "an error"}: ${String(r.result ?? "").slice(0, 300)}`);
        const u = r.usage ?? {};
        resolve({
          text: r.result ?? "",
          usage: { input: u.input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, output: u.output_tokens ?? 0 },
          costUsd: r.total_cost_usd ?? 0,
          ms: Date.now() - started,
        });
      } catch (e) { reject(new Error(`model call failed (exit ${code}): ${e.message} ${err.slice(0, 300)}`)); }
    });
  });
}

/** The reply, its token use (cache reads and writes apart), its cost and its time. Tries 3 times, then throws. */
export async function ask({ system, user, model = MODEL, tools, dirs }) {
  let last;
  for (let attempt = 0; attempt <= RETRY_WAITS_MS.length; attempt++) {
    try { return await once({ system, user, model, tools, dirs }); } catch (e) { last = e; }
    if (attempt < RETRY_WAITS_MS.length) await new Promise((r) => setTimeout(r, RETRY_WAITS_MS[attempt]));
  }
  throw last;
}

/** The JSON object in a reply: the last fenced block, else the outermost braces; undefined if none parses. */
export function json(text) {
  const blocks = [...String(text).matchAll(/```(?:json)?\s*([\s\S]*?)```/g)];
  for (const m of blocks.reverse()) { try { return JSON.parse(m[1].trim()); } catch { /* try the next */ } }
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  try { return JSON.parse(text.slice(a, b + 1)); } catch { return undefined; }
}
