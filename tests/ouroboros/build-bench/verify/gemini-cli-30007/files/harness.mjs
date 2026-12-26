// Runs the built gemini command against a stub Gemini API, in a home and a project of its own, as the issue's reporter did.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = process.cwd(), GEMINI = join(REPO, "bundle/gemini.js");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(what, fn, ms = 60000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = fn(); if (v) return v; }
  throw new Error(`no ${what} within ${ms / 1000} s`);
}
const EXIT_WAIT = 30000;

/** A shell call: it notes that it started, works for a while, then notes that it finished. */
export const shell = (name, { seconds = 4, trap = "" } = {}) => ({ name: "run_shell_command", args: { command: `bash work.sh ${name} ${seconds} "${trap}"` } });
const WORK = 'if [ -n "$3" ]; then trap "" $3; fi\necho "$1" >> started.txt\ni=0; while [ $i -lt $(($2 * 5)) ]; do sleep 0.2; i=$((i+1)); done\necho "$1" >> finished.txt\necho "output of $1"\n';

export class Project {
  constructor({ settings = {}, env = {} } = {}) {
    this.root = mkdtempSync(join(tmpdir(), "gm-")); this.home = join(this.root, "home"); this.dir = join(this.root, "proj");
    mkdirSync(join(this.home, ".gemini"), { recursive: true }); mkdirSync(this.dir);
    writeFileSync(join(this.dir, "work.sh"), WORK);
    writeFileSync(join(this.home, ".gemini/settings.json"), JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" }, folderTrust: { enabled: false } }, general: { enableAutoUpdate: false, enableAutoUpdateNotification: false }, privacy: { usageStatisticsEnabled: false }, ...settings }));
    this.env = env; this.requests = []; this.rounds = [];
  }
  /** The stub answers each request of the main conversation with the next round of tool calls, then with plain text. */
  async start() {
    this.server = createServer((req, res) => {
      let raw = ""; req.on("data", (d) => (raw += d)); req.on("end", () => {
        const body = raw ? JSON.parse(raw) : {};
        const main = req.url.includes("streamGenerateContent") && JSON.stringify(body.tools ?? "").includes("run_shell_command");
        if (req.url.includes("countTokens")) return res.end(JSON.stringify({ totalTokens: 10 }));
        let parts = [{ text: "All done." }];
        if (main) { this.requests.push(body.contents); const round = this.rounds.shift(); if (round) parts = [{ text: "Running it now." }, ...round.map((functionCall) => ({ functionCall }))]; }
        const answer = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } };
        if (req.url.includes("streamGenerateContent")) { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${JSON.stringify(answer)}\n\n`); }
        else { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(answer)); }
      });
    });
    await new Promise((r) => this.server.listen(0, "127.0.0.1", r));
    return this;
  }
  get fullEnv() {
    const keep = Object.fromEntries(["PATH", "LANG", "TMPDIR", "SHELL"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
    return { ...keep, HOME: this.home, TERM: "xterm-256color", NO_COLOR: "1", GEMINI_API_KEY: "stub", GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${this.server.address().port}`, GEMINI_CLI_TRUST_WORKSPACE: "true", ...this.env };
  }
  /** Starts gemini; stdin is not a terminal unless `pty` is asked for. */
  gemini(args, { pty = false, group = false } = {}) {
    const p = { out: "", done: false };
    const argv = [GEMINI, ...args, "--yolo", "-m", "gemini-2.5-flash"];
    if (pty) {
      const t = createRequire(join(REPO, "package.json"))("@lydell/node-pty").spawn(process.execPath, argv, { cwd: this.dir, env: this.fullEnv, cols: 120, rows: 40 });
      t.onData((d) => (p.out += d)); t.onExit((e) => { p.done = true; p.code = e.signal ? 128 + e.signal : e.exitCode; });
      p.pid = t.pid; p.write = (s) => t.write(s);
    } else {
      const c = spawn(process.execPath, argv, { cwd: this.dir, env: this.fullEnv, stdio: ["ignore", "pipe", "pipe"], detached: group });
      c.stdout.on("data", (d) => (p.out += d)); c.stderr.on("data", (d) => (p.out += d));
      c.on("exit", (code, signal) => { p.done = true; p.code = code ?? signal; }); p.pid = c.pid;
    }
    this.last = p;
    return p;
  }
  lines(f) { const p = join(this.dir, f); return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : []; }
  started(name) { return until(`start of the command ${name} (gemini said: ${this.last.out.slice(-400)})`, () => { if (this.last.done) throw new Error(`gemini ended first with ${this.last.code}: ${this.last.out.slice(-400)}`); return this.lines("started.txt").includes(name); }); }
  exited(p = this.last, ms = EXIT_WAIT) { return until(`exit of gemini`, () => p.done, ms).then(() => p.code); }
  /** Processes, of whatever parent, still running in the project's folder. */
  running() {
    return readdirSync("/proc").filter((d) => /^\d+$/.test(d)).flatMap((d) => {
      try { return readlinkSync(`/proc/${d}/cwd`) === this.dir ? [{ pid: +d, cmd: readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ").trim() }] : []; } catch { return []; }
    }).filter((x) => x.cmd);
  }
  shells() { return this.running().filter((x) => /work\.sh/.test(x.cmd)); }
  /** Waits past the time the command needs, then says what it did after gemini was stopped. */
  async leftovers(name, seconds = 4) {
    await sleep(1000); const alive = this.shells();
    if (alive.length) await sleep((seconds + 1) * 1000);
    return this.lines("finished.txt").includes(name) ? "the command ran on and completed" : alive.length ? `the command was still running 1 s after gemini ended: ${alive[0].cmd.slice(0, 80)}` : null;
  }
  /** The messages of the session files, each in its last recorded form. */
  messages() {
    const base = join(this.home, ".gemini/tmp"), files = existsSync(base) ? readdirSync(base, { recursive: true }).filter((f) => /chats\/session-.*\.jsonl?$/.test(f)).sort() : [];
    const by = new Map();
    for (const f of files) for (const l of readFileSync(join(base, f), "utf8").split("\n").filter(Boolean)) {
      let r; try { r = JSON.parse(l); } catch { continue; }
      // Cancelling can take a turn back out of the session: nothing from that message on is replayed.
      if (r.$rewindTo) { const ids = [...by.keys()], at = ids.indexOf(r.$rewindTo); if (at >= 0) for (const id of ids.slice(at)) by.delete(id); continue; }
      for (const m of [r, ...(r.messages ?? []), ...(r.$set?.messages ?? [])]) if (m.id && m.type) by.set(m.id, m);
    }
    return [...by.values()];
  }
  /** Every record of a call in the session, wherever the model turn keeps it. */
  records(mark) {
    return this.messages().filter((m) => m.type === "gemini").flatMap((m) => {
      const own = (m.toolCalls ?? []).map((t) => ({ name: t.name, args: t.args, status: t.status, result: t.result }));
      const parts = own.length ? [] : (Array.isArray(m.content) ? m.content : []).filter((p) => p.functionCall).map((p) => ({ name: p.functionCall.name, args: p.functionCall.args }));
      return [...own, ...parts];
    }).filter((t) => JSON.stringify(t.args ?? {}).includes(mark));
  }
  /** Resumes the session headless, and returns the calls and answers its first request shows the model. */
  async resume() {
    this.rounds = []; const from = this.requests.length;
    const p = this.gemini(["-p", "continue where you left off", "--resume", "latest"]);
    const code = await this.exited(p, 60000);
    const contents = this.requests[from];
    if (!contents) throw new Error(`the resumed run sent the model nothing (exit ${code}): ${p.out.slice(-300)}`);
    const parts = contents.flatMap((c) => c.parts ?? []);
    return { contents, calls: parts.filter((x) => x.functionCall).map((x) => x.functionCall), answers: parts.filter((x) => x.functionResponse).map((x) => x.functionResponse), text: JSON.stringify(contents) };
  }
  close() { this.server?.closeAllConnections(); this.server?.close(); for (const { pid } of this.running()) try { process.kill(pid, "SIGKILL"); } catch {} }
}
