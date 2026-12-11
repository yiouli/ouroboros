// Drives one headless Claude Code process through several turns, sending each turn only after the
// previous one's result event, and writes the full stream-json transcript.
// Usage: node drive.mjs <claude-bin> <transcript.jsonl> <cwd> <turn>... -- <extra claude args>
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createInterface } from "node:readline";

const [bin, transcript, cwd, ...rest] = process.argv.slice(2);
const sep = rest.indexOf("--");
const turns = sep < 0 ? rest : rest.slice(0, sep);
const extra = sep < 0 ? [] : rest.slice(sep + 1);
const log = createWriteStream(transcript);
const child = spawn(bin, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", ...extra], { cwd, stdio: ["pipe", "pipe", "inherit"] });
const send = (text) => child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n");

let i = 0;
const timer = setTimeout(() => { console.error("drive: timed out"); child.kill("SIGTERM"); }, 15 * 60_000);
send(turns[i++]);
createInterface({ input: child.stdout }).on("line", (line) => {
  log.write(line + "\n");
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type !== "result") return;
  if (i < turns.length) send(turns[i++]);
  else child.stdin.end();
});
child.on("exit", (code) => { clearTimeout(timer); log.end(); process.exit(code ?? 1); });
