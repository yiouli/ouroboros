#!/usr/bin/env node
// The tunnel's end in a case's box, started by the broker (broker.mjs) through the box's ssh, and again whenever it
// dies. It listens where envd would, on envd's socket and the gateway's port, and hands every connection to the broker.
// The broker asks it for one thing: a worktree's files, as a git pack of what the case's base commit does not hold.
//   box.mjs <envd's state folder> <base commit> [port]
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mux } from "./mux.mjs";

const [state, base, port = "7480"] = process.argv.slice(2);

/** Answers a line of JSON, { top, tree } or { error }, then the pack. The tree is the one envd would launch: tracked, changed and new files, not ignored ones. */
function pack(stream) {
  let asked = "";
  stream.on("data", (d) => {
    asked += d;
    if (!asked.includes("\n")) return;
    const { worktree } = JSON.parse(asked);
    const tmp = mkdtempSync(join(tmpdir(), "bench-index-"));
    try {
      const git = (args, o = {}) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"], ...o }).trim();
      const top = git(["rev-parse", "--show-toplevel"]);
      const env = { ...process.env, GIT_INDEX_FILE: join(tmp, "index") };
      const real = git(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      if (existsSync(real)) { copyFileSync(real, env.GIT_INDEX_FILE); const s = statSync(real); utimesSync(env.GIT_INDEX_FILE, s.atime, s.mtime); }
      execFileSync("git", ["-C", top, "add", "-A"], { env, stdio: ["ignore", "ignore", "pipe"] });
      const tree = execFileSync("git", ["-C", top, "write-tree"], { env, encoding: "utf8" }).trim();
      const objects = git(["rev-list", "--objects", tree, "--not", `${base}^{tree}`]).split("\n").map((l) => l.split(" ")[0]).filter(Boolean);
      stream.write(JSON.stringify({ top, tree }) + "\n");
      if (!objects.length) return stream.end();
      const p = spawn("git", ["-C", top, "pack-objects", "-q", "--stdout"], { stdio: ["pipe", "pipe", "ignore"] });
      p.stdin.end(objects.join("\n") + "\n");
      p.stdout.pipe(stream);
    } catch (e) {
      stream.end(JSON.stringify({ error: String(e.stderr || e.message).trim().slice(0, 500) }) + "\n");
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
}

const tunnel = mux(process.stdin, process.stdout, { odd: true, onOpen: (kind, s) => (kind === "pack" ? pack(s) : s.destroy()), onClose: () => process.exit(0) });
const hand = (kind) => createServer({ allowHalfOpen: true }, (c) => {
  const s = tunnel.open(kind);
  c.pipe(s).pipe(c);
  c.on("error", () => s.destroy()); c.on("close", () => s.destroy()); s.on("close", () => c.destroy());
});
mkdirSync(state, { recursive: true });
const sock = join(state, "envd.sock");
rmSync(sock, { force: true });
hand("api").listen(sock, () => {
  // A session that starts an envd of its own takes the socket: this ends, and the broker starts it again.
  const { ino } = statSync(sock);
  setInterval(() => { if (!existsSync(sock) || statSync(sock).ino !== ino) process.exit(1); }, 2000);
});
hand("web").listen(Number(port), "127.0.0.1");
hand("web").on("error", () => {}).listen(Number(port), "::1");
