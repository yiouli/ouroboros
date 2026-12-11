/**
 * `ob design`: a design's source (`design.yaml`), the three docs generated from it, and the check
 * that lints it (docs/system-design-skill/implementation.md).
 *
 * A source has one of two shapes. The two-field shape holds `details` and `implementation`, free
 * Markdown each: the render writes `implementation.md` alone, footnotes left in the field for GitHub
 * to render, and `review.md` is the design writer's (ob:z-communication-design). The earlier shape is
 * a few free Markdown fields in the order of thinking: problem, goals, requirements, the solution
 * level by level, implementation, overview, name. `review.md` holds every field but
 * `implementation`, which gets `implementation.md`; `appendix.md` collects the footnotes each field
 * defines, numbered in reading order. A design in the earlier shape moves at its next revision.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parse } from "yaml";
import { loadProfile } from "./profile.js";
import { readerWords } from "./prose.js";
import { checkProse } from "./prose-rules.js";

export const GENERATED = ["review.md", "implementation.md", "appendix.md"] as const;
export type DocName = (typeof GENERATED)[number];
const BANNER = "<!-- Generated from design.yaml by ob design render. Edit the source, not this file. -->";

// ---- the source ------------------------------------------------------------------------------

type Json = any; // the parsed source: validated field by field below rather than typed

export interface Design { path: string; src: Json }

/** A design path from an argument: a file, a folder holding design.yaml, or a topic under the docs dir. */
export function resolveDesign(arg: string, cwd = process.cwd()): string {
  const p = resolve(cwd, arg);
  if (existsSync(p)) return statSync(p).isDirectory() ? join(p, "design.yaml") : p;
  let root = cwd;
  try { root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { /* not a repo */ }
  let docs = "docs";
  try {
    const v = loadProfile({ dir: join(root, ".ouroboros") }).values["project.docs_dir"];
    if (typeof v === "string" && v) docs = v;
  } catch { /* no profile: the default */ }
  return join(root, docs, arg, "design.yaml");
}

export function loadDesign(path: string): Design {
  if (!existsSync(path)) throw new Error(`no design source at ${path}`);
  const src = parse(readFileSync(path, "utf8")) ?? {};
  return { path, src: typeof src === "object" && !Array.isArray(src) ? src : {} };
}

const list = (v: unknown): Json[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const TOP_FIELDS = ["problem", "goals", "requirements", "solution", "implementation", "overview", "name"];
const TWO_FIELDS = ["details", "implementation"];

/** Whether a source is in the two-field shape: it has `details`. A source that also has an earlier field mixes the two, and fails `schema`. */
export const isTwoField = (src: Json): boolean => isMap(src) && "details" in src;

/** The docs `ob design render` writes for a source: `implementation.md` alone for the two-field shape. */
export const generatedFor = (src: Json): DocName[] => (isTwoField(src) ? ["implementation.md"] : [...GENERATED]);
const MARKDOWN_FIELDS = ["problem", "goals", "requirements", "implementation", "overview"];

/** Schema problems (§7.1): every field present and non-empty, of its type, and no unknown key. */
export function schemaProblems(src: Json): string[] {
  const p: string[] = [];
  const md = (v: unknown, at: string) => { if (typeof v !== "string" || !v.trim()) p.push(`${at} is missing or empty`); };
  const line = (v: unknown, at: string) => { md(v, at); if (typeof v === "string" && v.trim().includes("\n")) p.push(`${at} must be one line`); };
  const unknown = (m: Record<string, unknown>, allowed: string[], at: string) => { for (const k of Object.keys(m)) if (!allowed.includes(k)) p.push(`${at ? `${at}.` : ""}${k} is not a field of the source`); };
  if (isTwoField(src)) {
    for (const k of Object.keys(src)) if (!TWO_FIELDS.includes(k)) p.push(`${k} is an earlier-shape field beside details: a source holds details and implementation, or the earlier fields, never a mix`);
    for (const f of TWO_FIELDS) md(src[f], f);
    return p;
  }
  unknown(src, TOP_FIELDS, "");
  for (const f of MARKDOWN_FIELDS) md(src[f], f);
  line(src.name, "name");
  const level = (s: unknown, at: string, named: boolean) => {
    if (!isMap(s)) { p.push(`${at} is missing or not a map`); return; }
    unknown(s, named ? ["name", "design", "subsystems"] : ["design", "subsystems"], at);
    if (named) line(s.name, `${at}.name`);
    md(s.design, `${at}.design`);
    if (s.subsystems !== undefined && !Array.isArray(s.subsystems)) p.push(`${at}.subsystems must be a list`);
    list(s.subsystems).forEach((c, k) => level(c, `${at}.subsystems[${k}]`, true));
  };
  level(src.solution, "solution", false);
  return p;
}

// ---- fields in reading order ------------------------------------------------------------------

/** One Markdown field where it lands: its doc, the heading the render gives it, and that heading's level. */
export interface Field { key: string; place: string; doc: DocName; heading: string; level: number; body: string }

function fields(src: Json): Field[] {
  const name = text(src.name);
  const out: Field[] = [];
  if (isTwoField(src)) {
    // details is one field, placed Details: its own headings are the parts records point at.
    if (text(src.details)) out.push({ key: "details", place: "Details", doc: "review.md", heading: "Details", level: 1, body: text(src.details) });
    if (text(src.implementation)) out.push({ key: "implementation", place: "Implementation", doc: "implementation.md", heading: "Implementation", level: 1, body: text(src.implementation) });
    return out;
  }
  const top = (key: string, heading: string) => { if (text(src[key])) out.push({ key, place: heading, doc: "review.md", heading, level: 2, body: text(src[key]) }); };
  top("overview", "Overview");
  top("problem", "Problem");
  top("goals", "Goals");
  top("requirements", "Requirements");
  const sol = src.solution;
  if (isMap(sol)) {
    out.push({ key: "solution.design", place: "Solution", doc: "review.md", heading: "Solution", level: 2, body: text(sol.design) });
    const walk = (subs: unknown, at: string, place: string, level: number) => list(subs).forEach((s, k) => {
      if (!isMap(s)) return;
      const n = text(s.name);
      const key = `${at}.subsystems[${k}]`;
      out.push({ key: `${key}.design`, place: `${place} › ${n}`, doc: "review.md", heading: n, level: Math.min(level, 6), body: text(s.design) });
      walk(s.subsystems, key, `${place} › ${n}`, level + 1);
    });
    walk(sol.subsystems, "solution", "Solution", 3);
  }
  if (text(src.implementation)) out.push({ key: "implementation", place: "Implementation", doc: "implementation.md", heading: `${name}: implementation`, level: 1, body: text(src.implementation) });
  return out;
}

/** The fields of a parsed source in reading order, for the context store's design reader. */
export const designFields = fields;

// ---- Markdown helpers ---------------------------------------------------------------------------

/** Splits Markdown into lines, marking each as inside a code fence or not (the fence lines count as inside). */
function fenced(md: string): { line: string; code: boolean }[] {
  let fence: string | null = null;
  return md.split("\n").map((line) => {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) { if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = null; return { line, code: true }; }
    if (m) { fence = m[1]!; return { line, code: true }; }
    return { line, code: false };
  });
}

interface Note { label: string; text: string }

/** Takes a field's footnote definitions out of its Markdown (§7.3). */
export function splitNotes(md: string): { body: string; notes: Note[] } {
  const lines = fenced(md);
  const body: string[] = [];
  const notes: Note[] = [];
  for (let i = 0; i < lines.length; i++) {
    const { line, code } = lines[i]!;
    const def = code ? null : /^\[\^([^\]\s]+)\]:\s?(.*)$/.exec(line);
    if (!def) { body.push(line); continue; }
    const out = [def[2]!];
    let j = i + 1;
    while (j < lines.length) {
      const l = lines[j]!.line;
      if (/^( {4}|\t)/.test(l)) { out.push(l.replace(/^( {4}|\t)/, "")); j++; continue; }
      if (!l.trim()) {
        let k = j;
        while (k < lines.length && !lines[k]!.line.trim()) k++;
        if (k < lines.length && /^( {4}|\t)/.test(lines[k]!.line)) { for (; j < k; j++) out.push(""); continue; }
      }
      break;
    }
    notes.push({ label: def[1]!, text: out.join("\n").trim() });
    i = j - 1;
  }
  return { body: body.join("\n").replace(/\n{3,}/g, "\n\n").trim(), notes };
}

const CITE = /\[\^([^\]\s]+)\](?!:)/g;

/** The labels a field's body cites, in order, outside code fences and inline code. */
function citations(body: string): string[] {
  const out: string[] = [];
  for (const { line, code } of fenced(body)) if (!code) for (const m of line.replace(/`[^`]*`/g, "").matchAll(CITE)) out.push(m[1]!);
  return out;
}

/** Shifts a field's own headings so its top one sits one level below `level`, never past `######`. */
function shiftHeadings(body: string, level: number): string {
  const lines = fenced(body);
  const levels = lines.filter((l) => !l.code).map((l) => /^(#{1,6}) /.exec(l.line)?.[1]!.length).filter((n): n is number => !!n);
  if (!levels.length) return body;
  const by = level + 1 - Math.min(...levels);
  return lines.map(({ line, code }) => {
    if (code) return line;
    const m = /^(#{1,6}) (.*)$/.exec(line);
    return m ? `${"#".repeat(Math.max(1, Math.min(6, m[1]!.length + by)))} ${m[2]}` : line;
  }).join("\n");
}

/** GitHub's heading anchor. */
const slug = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/g, "-");
const para = (...parts: string[]) => parts.map((s) => s.trim()).filter(Boolean).join("\n\n");

// ---- render ----------------------------------------------------------------------------------

function header(name: string, self: DocName): string {
  const names: Record<DocName, string> = { "review.md": "Review", "implementation.md": "Implementation", "appendix.md": "Appendix" };
  const links = GENERATED.filter((n) => n !== self).map((n) => `[${names[n]}](${n})`).join(" · ");
  const title = self === "review.md" ? name : `${name}: ${names[self].toLowerCase()}`;
  return para(BANNER, `# ${title}`, links);
}

/** `implementation.md` of a two-field source: the field as is under a header that links back to review.md. */
function renderTwoField(src: Json): Partial<Record<DocName, string>> {
  const impl = text(src.implementation);
  return { "implementation.md": para(BANNER, "# Implementation", "[Review](review.md)", impl ? shiftHeadings(impl, 1) : "") + "\n" };
}

/** The docs a source renders to: the three of the earlier shape, or `implementation.md` alone for the two-field shape. */
export function renderDesign(d: Design): Partial<Record<DocName, string>> {
  const src = d.src;
  if (isTwoField(src)) return renderTwoField(src);
  const name = text(src.name) || basename(dirname(d.path));
  const fs = fields({ ...src, name });
  let n = 0;
  const collected: { field: Field; notes: { n: number; label: string; text: string }[] }[] = [];
  const bodies = new Map<string, string>();
  for (const f of fs) {
    const { body, notes } = splitNotes(f.body);
    const numbers = new Map<string, number>();
    for (const label of citations(body)) if (!numbers.has(label)) numbers.set(label, ++n);
    const masked = fenced(body).map(({ line, code }) => code ? line : line.replace(/(`[^`]*`)|\[\^([^\]\s]+)\](?!:)/g, (m, inline, label) => {
      if (inline) return m;
      const k = numbers.get(label);
      return k ? `[[${k}]](appendix.md#${k}-${slug(label)})` : m;
    })).join("\n");
    bodies.set(f.key, shiftHeadings(masked, f.level));
    const cited = [...numbers].map(([label, k]) => ({ n: k, label, text: notes.find((x) => x.label === label)?.text ?? "" }));
    if (cited.length) collected.push({ field: f, notes: cited });
  }

  const review: string[] = [header(name, "review.md")];
  for (const f of fs.filter((x) => x.doc === "review.md")) review.push(`${"#".repeat(f.level)} ${f.heading}`, bodies.get(f.key) ?? "");
  const impl = fs.find((f) => f.key === "implementation");
  const implementation = para(header(name, "implementation.md"), impl ? bodies.get(impl.key) ?? "" : "");

  const appendix: string[] = [header(name, "appendix.md")];
  if (!collected.length) appendix.push("This design cites no references.");
  for (const { field, notes } of collected) {
    appendix.push(`## ${field.place}`);
    for (const x of notes) appendix.push(`### ${x.n}. ${x.label}`, x.text, `Cited in [${field.heading}](${field.doc}#${slug(field.heading)}).`);
  }
  return { "review.md": para(...review) + "\n", "implementation.md": implementation + "\n", "appendix.md": para(...appendix) + "\n" };
}

/** Writes the generated docs beside the source. A partial source renders the fields it has. */
export function writeRendered(path: string): DocName[] {
  const d = loadDesign(path);
  const docs = renderDesign(d);
  const names = generatedFor(d.src);
  for (const name of names) writeFileSync(join(dirname(path), name), docs[name]!);
  return names;
}

// ---- check -----------------------------------------------------------------------------------

export interface CheckResult { name: string; pass: boolean; warn?: boolean; detail?: string }

const DATED: [string, RegExp][] = [
  ["status line", /^\s*[*_]*\s*status\s*[*_]*\s*:/im],
  ["year", /\b(?:19|20)\d{2}\b/],
  ["date", /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.? \d{1,2}\b/],
  ["verification claim", /\b(?:verified|confirmed)\s+(?:on|with)\b|\btested\s+on\b/i],
  ["time-relative wording", /(?<!\b(?:a|an|the|any|all)\s)\bpreviously\b|\bformerly\b|\bfor now\b|\b(?:tested|seen|built|measured|verified|found)\s+so far\b|\bnot yet (?:tested|verified|built|implemented|measured)\b|\bas of\b/i],
];
const DELTA = [
  /\bno longer\s+(?:use|uses|need|needs|poll|polls|require|requires|run|runs|store|stores|support|supports|depend|depends)\b/i,
  /\breplac(?:es|ed|ing)\s+(?:the\s+)?(?:old|previous|existing|current|legacy|former)\b/i,
  /\((?:new|changed|added|removed|updated)\)/i,
  /\b(?:the|this|a|our)\s+re-?design\b/i,
];
const JUDGMENT = /\b(?:works|correctly|properly|as expected)\b/i;
const DIAGRAM_TYPES = /^\s*(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|quadrantChart|requirementDiagram|gitGraph|mindmap|timeline|sankey-beta|xychart-beta|block-beta|packet-beta|architecture-beta|C4Context)\b/;

/** A field's prose for the wording checks: no footnote definitions, code fences or inline code. */
const prose = (body: string) => fenced(splitNotes(body).body).filter((l) => !l.code).map((l) => l.line.replace(/`[^`]*`/g, "``")).join("\n");

const mermaid = (body: string): string[] => [...body.matchAll(/^\s*```mermaid\n([\s\S]*?)^\s*```/gm)].map((m) => m[1] ?? "");


/** The build plan table in `implementation` (§7.7), or the reason there is none. */
export function buildPlan(md: string): { rows: { n: number; deps: string; done: string }[] } | { missing: string } {
  const lines = fenced(md).map((l) => (l.code ? "" : l.line));
  const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i]!.trim().startsWith("|") ? cells(lines[i]!) : [];
    if (head[0] !== "Increment") continue;
    const dep = head.findIndex((c) => /^depends on$/i.test(c));
    const done = head.findIndex((c) => /^done when$/i.test(c));
    if (dep < 0 || done < 0) return { missing: "the Increment table has no Depends on or Done when column" };
    const rows: { n: number; deps: string; done: string }[] = [];
    for (let j = i + 2; j < lines.length && lines[j]!.trim().startsWith("|"); j++) {
      const c = cells(lines[j]!);
      rows.push({ n: Number(/^\d+/.exec(c[0] ?? "")?.[0] ?? rows.length + 1), deps: c[dep] ?? "", done: c[done] ?? "" });
    }
    return { rows };
  }
  return { missing: "implementation has no table whose first column is Increment" };
}

export function checkDesign(path: string): CheckResult[] {
  const r: CheckResult[] = [];
  const add = (name: string, problems: string[], okDetail = "") => r.push(problems.length ? { name, pass: false, detail: problems.join("\n      ") } : { name, pass: true, detail: okDetail });
  const warn = (name: string, problems: string[]) => { if (problems.length) r.push({ name, pass: false, warn: true, detail: problems.join("\n      ") }); };
  let d: Design;
  try { d = loadDesign(path); } catch (e) { return [{ name: "schema", pass: false, detail: (e as Error).message }]; }
  const src = d.src;
  add("schema", schemaProblems(src));
  const fs = fields(src);
  const twoField = isTwoField(src);

  const notes: string[] = [];
  for (const f of fs) {
    const { body, notes: defs } = splitNotes(f.body);
    const cited = new Set(citations(body));
    const defined = new Set<string>();
    for (const x of defs) { if (defined.has(x.label)) notes.push(`${f.key} defines [^${x.label}] twice`); defined.add(x.label); }
    for (const l of cited) if (!defined.has(l)) notes.push(`${f.key} cites [^${l}] but doesn't define it`);
    for (const l of defined) if (!cited.has(l)) notes.push(`${f.key} defines [^${l}] but never cites it`);
  }
  add("footnotes", notes);

  let docs: Partial<Record<DocName, string>> | undefined;
  try { docs = renderDesign(d); } catch { docs = undefined; }
  const stale: string[] = [];
  for (const name of generatedFor(src)) {
    const file = join(dirname(path), name);
    if (!existsSync(file)) stale.push(`${name} is missing; run ob design render`);
    else if (!docs || readFileSync(file, "utf8") !== docs[name]) stale.push(`${name} differs from a fresh render; edit the source and run ob design render`);
  }
  add("fresh", stale);

  const dated: string[] = [];
  const delta: string[] = [];
  for (const f of fs) {
    const s = prose(f.body);
    for (const [name, re] of DATED) { const m = re.exec(s); if (m) dated.push(`${f.key}: ${name} "${m[0]}"`); }
    for (const re of DELTA) { const m = re.exec(s); if (m) delta.push(`${f.key}: "${m[0]}"`); }
  }
  add("timeless", dated);
  warn("change wording", delta);

  const refDir = join(dirname(path), "reference");
  const refs = existsSync(refDir) ? readdirSync(refDir).filter((f) => f.endsWith(".md")).map((f) => basename(f, ".md")) : [];
  const prior: string[] = [];
  for (const f of fs) for (const name of refs) if (prose(f.body).includes(name)) prior.push(`${f.key} names the reference doc ${name}`);
  add("prior art", prior, refs.join(", "));

  const blocks = fs.flatMap((f) => mermaid(f.body).map((s) => ({ at: f.key, s })));
  const bad = blocks.filter((b) => !DIAGRAM_TYPES.test(b.s.split("\n").find((l) => l.trim() && !l.trim().startsWith("%%")) ?? "")).map((b) => `${b.at} has a Mermaid block that doesn't start with a known diagram type`);
  add("diagrams", bad, `${blocks.length} blocks`);

  const plan = buildPlan(text(src.implementation));
  const inc: string[] = [];
  const judged: string[] = [];
  if ("missing" in plan) inc.push(plan.missing);
  else {
    for (const row of plan.rows) {
      for (const dep of row.deps.split(/[,\s]+/).filter((x) => x && !/^(none|-|—)$/i.test(x))) {
        const k = Number(/^\d+/.exec(dep)?.[0]);
        if (!Number.isInteger(k) || k < 1 || k >= row.n) inc.push(`increment ${row.n} depends on ${dep}, which isn't an earlier increment`);
      }
      if (!row.done) inc.push(`increment ${row.n} has an empty Done when`);
      else if (JUDGMENT.test(row.done)) judged.push(`increment ${row.n}'s Done when says "${JUDGMENT.exec(row.done)![0]}"`);
    }
  }
  add("build plan", inc, "rows" in plan ? `${plan.rows.length} increments` : "");
  warn("build plan wording", judged);

  // ob's rule check on the review doc, the same one `ob prose check` runs: the rendered one in the
  // earlier shape, the design writer's file in the two-field shape. It warns; it never fails. No
  // row holds a size.
  const reviewFile = join(dirname(path), "review.md");
  const review = twoField ? (existsSync(reviewFile) ? readFileSync(reviewFile, "utf8") : undefined) : docs?.["review.md"];
  if (review !== undefined) {
    let extra: Record<string, string> = {};
    try { extra = readerWords(); } catch { /* no settings: ob's own word list alone */ }
    const hits = checkProse(review, { extraWords: extra });
    if (hits.length) warn("wording", hits.map((h) => `review.md line ${h.line}: ${h.rule}: ${h.message}`));
    else r.push({ name: "wording", pass: true, detail: "review.md passes ob prose check" });
  }
  return r;
}

// ---- the command -----------------------------------------------------------------------------

const USAGE = "usage: ob design <render|check> <topic | path>";

export function designCommand(cmd: string | undefined, rest: string[], io: { out: (s: string) => void; err: (s: string) => void }): number {
  const [arg] = rest;
  if (!arg || (cmd !== "render" && cmd !== "check")) { io.err(USAGE); return 64; }
  const path = resolveDesign(arg);
  try {
    if (cmd === "render") {
      for (const name of writeRendered(path)) io.out(`wrote ${join(dirname(path), name)}`);
      return 0;
    }
    io.out(`checking ${path}`);
    const results = checkDesign(path);
    for (const x of results) io.out(`${x.pass ? "ok  " : x.warn ? "warn" : "FAIL"}  ${x.name}${x.detail ? (x.pass ? `  (${x.detail})` : `\n      ${x.detail}`) : ""}`);
    return results.some((x) => !x.pass && !x.warn) ? 1 : 0;
  } catch (e) {
    io.err((e as Error).message);
    return 2;
  }
}
