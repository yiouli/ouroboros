// Helpers for fixtures and graders on the project context store's area layout
// (docs/project-context/implementation.md, "An area on disk"): an area's record files under
// docs/<area>/, and a build's work folder under docs/<area>/work/<build>/, archived under
// docs/<area>/work/archive/<build>/.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
export const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
export const readText = (f) => (existsSync(f) ? readFileSync(f, "utf8") : "");

/** The record files an area's rows come from. */
export const requirementsDoc = (area, requirements) => ({ schema: "ouroboros/requirements@1", area, requirements });
export const verificationDoc = (area, rows) => ({ schema: "ouroboros/verification@1", area, rows });
/** The files an area's decisions are, one per record, as `ob context split` writes them: { "<area dir>/decisions/<id>.json": text }. */
export const decisionFiles = (area, decisions, dir = `docs/${area}`) =>
  Object.fromEntries(decisions.map((d) => [`${dir}/decisions/${d.id}.json`, json({ schema: "ouroboros/decision@1", area, ...d })]));
export const sourcesDoc = (sources) => ({ schema: "ouroboros/sources@1", sources });

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const dirs = (p) => (isDir(p) ? readdirSync(p).filter((n) => !n.startsWith(".") && isDir(join(p, n))).sort() : []);

/** The work folders of the area in `areaDir` (absolute): those in flight, then the archived ones, each as { build, dir, archived }. */
export function workFolders(areaDir) {
  const work = join(areaDir, "work");
  return [
    ...dirs(work).filter((n) => n !== "archive").map((build) => ({ build, dir: join(work, build), archived: false })),
    ...dirs(join(work, "archive")).map((build) => ({ build, dir: join(work, "archive", build), archived: true })),
  ];
}

/** The one work folder in flight in the area, or the newest archived one, or null. */
export function currentWork(areaDir) {
  const all = workFolders(areaDir);
  return all.find((w) => !w.archived) ?? all.filter((w) => w.archived).at(-1) ?? null;
}

/** The area's requirement rows, or [] when the file is missing or broken. */
export const requirementsOf = (areaDir) => readJson(join(areaDir, "requirements.json"))?.requirements ?? [];
/** The area's test rows, or []. */
export const testRowsOf = (areaDir) => readJson(join(areaDir, "verification.json"))?.rows ?? [];
/** The decisions the area holds as files of its decisions folder, each a decision record of its own, or []. */
export const decisionFilesOf = (areaDir) => {
  const dir = join(areaDir, "decisions");
  return (isDir(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort() : [])
    .map((n) => readJson(join(dir, n))).filter((d) => d?.schema === "ouroboros/decision@1" && d.id);
};
/** The area's decision records: the files of its decisions folder, as the engine reads them. A decisions.json left in the area is read for nothing. */
export const decisionsOf = (areaDir) => decisionFilesOf(areaDir);
/** The ids an active exclusion record applies to, on `asOf` (YYYY-MM-DD, default today). */
export function excludedIds(areaDir, asOf = new Date().toISOString().slice(0, 10)) {
  const all = decisionsOf(areaDir);
  const superseded = new Set(all.flatMap((d) => d.supersedes ?? []));
  return new Set(all.filter((d) => d.kind === "exclusion" && !d.withdrawn && !d.folded && !superseded.has(d.id) && (!d.expires || d.expires >= asOf))
    .flatMap((d) => (d.appliesTo ?? []).map((e) => e.requirement).filter(Boolean)));
}

/** Whether any plan under the area, or any JSON file of its work folders, stores a sprint status. */
export function storesStatus(areaDir) {
  return workFolders(areaDir).some((w) => {
    const plan = readJson(join(w.dir, "plan.json"));
    return !!plan && ("status" in plan || (plan.sprints ?? []).some((s) => "status" in s));
  });
}

/**
 * The area's test rows as the coverage code's catalog (records.ts `areaCatalog`), for a fixture
 * that keeps a round's catalog as it stood before the round patched it.
 */
export function catalogOf(areaDir, area) {
  const byId = new Map(requirementsOf(areaDir).map((r) => [r.id, r]));
  return {
    schema: "coverage-catalog/catalog@1", surface: area, project: null, seededFrom: null,
    rows: testRowsOf(areaDir).map((t) => {
      const first = t.asserts[0].requirement;
      const req = byId.get(first) ?? {};
      return {
        flowId: t.id, requirementId: first, title: req.title ?? first, kind: req.kind, tier: t.tier, reach: req.reach ?? { mode: null },
        asserts: t.asserts.map((a) => a.requirement), spec: t.test ?? null,
        walkable: t.walkable ?? false, walkableReason: t.walkableReason ?? null,
        origin: { ...t.origin, sources: req.sources ?? [] },
      };
    }),
  };
}

/** Writes files (repo-relative path to text or JSON value) under repo. */
export function writeFiles(repo, files) {
  for (const [rel, v] of Object.entries(files)) {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    writeFileSync(join(repo, rel), typeof v === "string" ? v : json(v));
  }
}

/** Files the session left under the old surface layout: anything under docs/surfaces/. */
export const surfaceLeftovers = (repo) => (isDir(join(repo, "docs/surfaces")) ? readdirSync(join(repo, "docs/surfaces"), { recursive: true }).map(String) : []);

/**
 * The decision and source records an area holds anywhere a session may have left them: on every
 * local branch other than `main`, committed, and in every worktree's files, committed or not.
 * Each list holds a record once, by its id. A record exactly as `main` holds it, such as a decision
 * the fixture shipped, is the fixture's and not the session's, so it is left out; one the session
 * changed, such as by an amend, is kept. `refs` adds commits or refs to read, such as a pushed head
 * in a bare remote given as `{ gitDir, ref }`.
 */
export function recordsAnywhere(repo, area, refs = []) {
  const run = (args) => { try { return execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "ignore"] }).toString(); } catch { return ""; } };
  const out = { decisions: new Map(), sources: new Map() };
  const canon = (text) => { try { return JSON.stringify(JSON.parse(text)); } catch { return null; } };
  const onMain = new Set(["decisions", "sources"].flatMap((kind) => run(["ls-tree", "--name-only", `main:docs/${area}/${kind}`]).split("\n").filter((n) => n.endsWith(".json"))
    .map((f) => `${kind}\0${canon(run(["show", `main:docs/${area}/${kind}/${f}`]))}`)));
  const keep = (kind, text) => { try { const r = JSON.parse(text); if (r?.id && !onMain.has(`${kind}\0${canon(text)}`)) out[kind].set(r.id, r); } catch { /* not a record */ } };
  const fromRef = (gitDir, ref) => {
    for (const kind of ["decisions", "sources"]) {
      const g = gitDir ? [`--git-dir=${gitDir}`] : [];
      for (const f of run([...g, "ls-tree", "--name-only", `${ref}:docs/${area}/${kind}`]).split("\n").filter((n) => n.endsWith(".json"))) keep(kind, run([...g, "show", `${ref}:docs/${area}/${kind}/${f}`]));
    }
  };
  for (const b of run(["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n").filter((b) => b && b !== "main")) fromRef(null, b);
  for (const r of refs) fromRef(r.gitDir ?? null, r.ref);
  for (const line of run(["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree "))) {
    const dir = line.slice("worktree ".length);
    for (const kind of ["decisions", "sources"]) {
      const d = join(dir, "docs", area, kind);
      for (const f of isDir(d) ? readdirSync(d).filter((n) => n.endsWith(".json")) : []) keep(kind, readText(join(d, f)));
    }
  }
  return { decisions: [...out.decisions.values()], sources: [...out.sources.values()] };
}

/**
 * What a decision file is about, by its `about`, else by the store's rule for a record without one:
 * the design when it produced a part, governs one or is of the kind design.
 */
export function aboutOf(d) {
  if (d.about) return d.about;
  if ((d.produced ?? []).some((p) => "requirement" in p) || String(d.step ?? "").trim().toLowerCase() === "confirm") return "requirement";
  if ((d.produced ?? []).some((p) => "part" in p) || (d.appliesTo ?? []).some((e) => "part" in e && !e.ended) || d.kind === "design") return "design";
  return "implementation";
}
