// outsideRead(text, { reader, seen, job, reads, profileDir, env }): one verdict by ob's outside reader, for eval
// graders. It runs this repository's own `ob prose read --json`, never the plugin copy under test,
// with the kept examples' settings folder as OB_PROFILE_DIR unless the caller names another, so a
// grade depends on neither the machine's own settings nor the copy being tested. Every call gets a
// new temp file for the text and a new empty OB_STATE_HOME, so no chain of reads carries over.
// Returns the ReadResult, or { error } when the outside reader could not run (exit 3).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = join(HERE, "..", "..", "..");
export const OB = join(REPO, "plugins", "ouroboros", "bin", "ob");
// The two pass lines, as ob prose read holds them (packages/ob-cli/src/prose-read.ts), for graders.
export const FOLLOW_LINE = 0.21;
export const SPARE_LINE = 0.2;
export const KEPT = join(REPO, "tests", "ouroboros", "evals", "outside-reader");

export function outsideRead(text, { reader = "owner", seen = [], job, reads = 1, profileDir = join(KEPT, "profile"), env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ob-outside-read-"));
  try {
    const file = join(dir, "message.md");
    writeFileSync(file, text);
    const args = ["prose", "read", file, "--json", "--reader", reader];
    for (const s of seen) args.push("--seen", s);
    if (job) args.push("--job", job);
    // Eval graders pass reads: 3, so a verdict is the middle of three reads, as the writing step's is.
    if (reads > 1) args.push("--reads", String(reads));
    const runEnv = { ...process.env, OB_PROFILE_DIR: profileDir, OB_STATE_HOME: join(dir, "state"), ...env };
    for (const k of Object.keys(runEnv)) if (k === "CLAUDECODE" || (k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_OAUTH_TOKEN")) delete runEnv[k];
    let stdout = "";
    let code = 0;
    try {
      stdout = execFileSync(process.execPath, [OB, ...args], { env: runEnv, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      code = e.status ?? 3;
      stdout = String(e.stdout ?? "");
      if (code !== 1) return { error: `ob prose read exited ${code}: ${String(e.stderr ?? "").trim().slice(0, 400)}` };
    }
    try { return JSON.parse(stdout); } catch { return { error: `unreadable result: ${stdout.slice(0, 200)}` }; }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every read a session under test ran with its own outside reader, oldest first, from its state folder. */
export function sessionReads(state) {
  const out = [];
  for (const id of existsSync(state) ? readdirSync(state) : []) {
    const dir = join(state, id, "prose", "reads");
    if (existsSync(dir)) for (const f of readdirSync(dir)) out.push(JSON.parse(readFileSync(join(dir, f), "utf8")));
  }
  return out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}
