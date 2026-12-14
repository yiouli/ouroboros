#!/usr/bin/env node
// Saves one eval results folder into the private results repo, yiouli/ob-eval-results, at the path given, such as
// hello-bench/runs/<run>/<case>. The local folder is left as it is. The repo checkout (repo/), the packed copy
// (out.tgz), installed packages and any file GitHub would refuse stay out. A path the results repo already holds is
// never written, so no run overwrites another. A failure prints one line and returns false: it never fails the run.
// OB_EVAL_RESULTS_REPO names another repo (owner/name or a git URL); OB_EVAL_RESULTS_REPO=off saves nothing.
//   node save-results.mjs <local folder> <path in the results repo>
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BYTES = 95 * 2 ** 20;

export function saveResults(from, to, { repo = process.env.OB_EVAL_RESULTS_REPO || "yiouli/ob-eval-results", clone = join(homedir(), ".cache/ob-eval-results"), say = console.log } = {}) {
  if (repo === "off") return false;
  try {
    const root = resolve(from);
    if (!readdirSync(root, { recursive: true }).some((f) => keep(root, join(root, f)) && statSync(join(root, f)).isFile())) throw new Error(`${from} holds nothing to save`);
    const url = /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}.git` : repo;
    // A shallow, sparse clone: this machine holds only the folder being saved, never other runs' files.
    const dir = join(clone, repo.replace(/[^\w.-]+/g, "_"));
    const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (!existsSync(join(dir, ".git"))) {
      rmSync(dir, { recursive: true, force: true });
      execFileSync("git", ["clone", "-q", "--depth", "1", "--filter=blob:none", "--sparse", url, dir], { stdio: ["ignore", "pipe", "pipe"] });
    }
    const branch = git("rev-parse", "--abbrev-ref", "HEAD").trim();
    // A push that loses to another machine's starts again from the new tip, once.
    for (let attempt = 0; ; attempt++) {
      git("fetch", "-q", "--depth", "1", "origin", branch);
      git("reset", "-q", "--hard", "FETCH_HEAD");
      if (git("ls-tree", "-d", "HEAD", "--", to).trim()) throw new Error(`the results repo already holds ${to}`);
      git("sparse-checkout", "set", to);
      cpSync(root, join(dir, to), { recursive: true, filter: (src) => keep(root, src) });
      git("add", "-A", "--", to);
      git("commit", "-qm", `${to}`);
      try { git("push", "-q", "origin", `HEAD:${branch}`); break; } catch (e) { if (attempt) throw e; }
    }
    say(`results saved to GitHub: ${repo} ${to}`);
    return true;
  } catch (e) {
    const why = String(e.stderr || e.message || e).trim().split("\n").filter(Boolean).at(-1);
    say(`results not saved to GitHub: ${why}`);
    return false;
  }
}

/** Where a case's run folder, ~/.cache/ob-<eval>/runs/<run>/<case>, goes in the results repo. */
export const resultsPath = (eval_, runDir) => `${eval_}/runs/${basename(dirname(runDir))}/${basename(runDir)}`;

function keep(root, src) {
  const parts = relative(root, src).split("/");
  if (["repo", "out.tgz"].includes(parts[0]) || parts.some((p) => p === "node_modules" || p === ".venv")) return false;
  const s = statSync(src);
  return s.isDirectory() || s.size <= MAX_BYTES;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [from, to] = process.argv.slice(2);
  if (!from || !to) { console.error("usage: save-results.mjs <local folder> <path in the results repo>"); process.exit(64); }
  saveResults(from, to);
}
