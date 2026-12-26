// Captures an agent's whole change from the case's base, wherever in the repo it left it: the checked-out tree,
// other local branches, and extra worktrees (an agent asked for "one pull request per fix" may build each fix on
// its own branch and leave the main checkout clean). Writes into outDir:
// origin, when given, is the case's own remote (lib/origin.mjs): a branch pushed there and deleted here still counts.
// leaveOut names files that are not the agent's change, such as those of the case's ob setup.
//   changes.patch   everything from the base: one tip's diff, or the tips merged into one tree, or, when they
//                   conflict, each tip's diff in turn under a "# tip <name>" header;
//   tips/<name>.patch  each tip's own diff, when there is more than one;
//   repo.bundle     the agent's commits and snapshots past the base, so nothing it built is lost once its machine
//                   is gone. It holds no base history: in a clone of the project at the base, run
//                   git fetch <path>/repo.bundle 'refs/*:refs/agent/*'. refs/bench/* are snapshots of uncommitted work.
// Returns { files, lines, commits, stat, tips }.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Environments the agent built while working are not part of its change, even where the repo forgot to ignore them.
const ENVS = ["node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".turbo", ".pnpm-store"];
const SNAP = ["-c", "user.name=build-bench", "-c", "user.email=build-bench@invalid"];

export function captureChanges(repo, base, outDir, { origin = null, leaveOut = [] } = {}) {
  const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...SNAP, ...a], { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });
  const tryGit = (cwd, ...a) => { try { return git(cwd, ...a); } catch { return null; } };
  const ahead = (tip) => +(tryGit(repo, "rev-list", "--count", `${base}..${tip}`) ?? "0").trim();

  // Each worktree's uncommitted work becomes a snapshot commit on refs/bench/<n>, leaving its branch where it was.
  const trees = git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
  const tips = [];
  trees.forEach((wt, i) => {
    if (!existsSync(wt)) return;
    git(wt, "add", "-A", "--", ".", ...ENVS.map((d) => `:(exclude,glob)**/${d}/**`));
    const head = tryGit(wt, "rev-parse", "HEAD")?.trim();
    const tree = git(wt, "write-tree").trim();
    const name = i === 0 ? "checkout" : `worktree-${(tryGit(wt, "rev-parse", "--abbrev-ref", "HEAD") ?? `${i}`).trim()}`;
    const snap = head && git(wt, "rev-parse", `${head}^{tree}`).trim() === tree ? head : git(wt, "commit-tree", tree, ...(head ? ["-p", head] : []), "-m", `build-bench snapshot of ${wt}`).trim();
    git(repo, "update-ref", `refs/bench/${i}`, snap);
    tips.push({ name, sha: snap });
  });
  for (const line of git(repo, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads").trim().split("\n").filter(Boolean)) {
    const [name, sha] = line.split(" ");
    tips.push({ name, sha });
  }
  if (origin) {
    git(repo, "fetch", "-q", origin, "+refs/heads/*:refs/bench-origin/*");
    for (const line of git(repo, "for-each-ref", "--format=%(refname:lstrip=2) %(objectname)", "refs/bench-origin").trim().split("\n").filter(Boolean)) {
      const [name, sha] = line.split(" ");
      // The project's records branch holds a build's notes, not its change.
      if (name !== "ob-records") tips.push({ name: `origin-${name}`, sha });
    }
  }
  // Keep the tips with work past the base, once each, and drop any another tip already contains.
  let kept = tips.filter((t, i) => ahead(t.sha) > 0 && tips.findIndex((u) => u.sha === t.sha) === i);
  kept = kept.filter((t) => !kept.some((u) => u.sha !== t.sha && tryGit(repo, "merge-base", "--is-ancestor", t.sha, u.sha) !== null));

  const diff = (to, ...a) => git(repo, "diff", ...a, base, to, "--", ".", ...leaveOut.map((f) => `:(exclude,literal)${f}`));
  let patch = "", numstat = "";
  if (kept.length === 1) { patch = diff(kept[0].sha, "--binary"); numstat = diff(kept[0].sha, "--numstat"); }
  else if (kept.length > 1) {
    mkdirSync(join(outDir, "tips"), { recursive: true });
    for (const t of kept) writeFileSync(join(outDir, "tips", `${t.name.replace(/[^A-Za-z0-9._-]+/g, "_")}.patch`), diff(t.sha, "--binary"));
    // One tree with every tip merged in, when they merge cleanly (git 2.38+).
    let tree = git(repo, "rev-parse", `${kept[0].sha}^{tree}`).trim(), commit = kept[0].sha;
    for (const t of kept.slice(1)) {
      const out = tryGit(repo, "merge-tree", "--write-tree", commit, t.sha);
      if (!out) { tree = null; break; }
      tree = out.split("\n")[0].trim();
      commit = git(repo, "commit-tree", tree, "-p", commit, "-p", t.sha, "-m", "build-bench merge of the agent's tips").trim();
    }
    if (tree) { git(repo, "update-ref", "refs/bench/merged", commit); patch = diff(commit, "--binary"); numstat = diff(commit, "--numstat"); }
    else for (const t of kept) { patch += `# tip ${t.name}\n${diff(t.sha, "--binary")}`; numstat += diff(t.sha, "--numstat"); }
  }
  writeFileSync(join(outDir, "changes.patch"), patch);
  const byFile = new Map();
  for (const [a, d, f] of numstat.trim().split("\n").filter(Boolean).map((l) => l.split("\t"))) {
    const s = byFile.get(f) ?? { file: f, added: 0, deleted: 0 };
    s.added += a === "-" ? 0 : +a; s.deleted += d === "-" ? 0 : +d; byFile.set(f, s);
  }
  const stat = [...byFile.values()];
  if (kept.length) tryGit(repo, "bundle", "create", join(outDir, "repo.bundle"), "--branches", "--glob=refs/bench/*", "--glob=refs/bench-origin/*", `^${base}`);
  // The agent's own commits, not the snapshots and merges made here.
  const commits = kept.length ? +git(repo, "rev-list", "--count", "--invert-grep", "--grep=^build-bench ", ...kept.map((t) => t.sha), `^${base}`).trim() : 0;
  return { files: stat.length, lines: stat.reduce((s, x) => s + x.added + x.deleted, 0), commits, stat, tips: kept.map((t) => t.name) };
}
