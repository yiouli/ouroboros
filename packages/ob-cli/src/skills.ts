/**
 * `ob skills sync [--check]`: the per-project skills written from the profile (docs/ob-hello/rework-plan.md §2;
 * redesign-gaps D3, D5, G7, G14). The profile holds the facts and the skill holds the procedure, so a skill
 * file has three parts: generated frontmatter, a generated block of the profile slice's facts between two
 * markers, and below the end marker the maintained procedure, which sync never changes.
 *
 * A file whose markers are damaged is refused and never written. A file with no markers, such as a
 * hand-written skill, is adopted: the header goes on top and its whole body, minus its frontmatter, is kept.
 * A description is generated only for a new file; a file that has one, hand-written or not, keeps it.
 * A generated skill whose slice is now empty, or whose unit is gone, is reported as orphaned and never deleted.
 * A unit's check-<unit> skill is not generated: the profile holds no checks, and sync leaves that file alone.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parse } from "yaml";
import { OBSERVE_KINDS } from "./schema.js";
import { getPath, loadProfile, type LoadOptions } from "./profile.js";
import { unitsOf } from "./parts.js";
import { syncClaims } from "./claims.js";

type Tree = Record<string, unknown>;
type Values = Record<string, unknown>;

export const START = "<!-- ob:generated from .ouroboros/profile.yaml ";
const START_TAIL = "; ob skills sync rewrites this block -->";
export const END = "<!-- ob:end generated -->";

/** One skill the profile calls for: its name, the slice it comes from, and what its header holds. */
export interface SkillSpec {
  name: string;
  /** The unit it belongs to, or undefined for a project skill. */
  unit?: string;
  /** The profile slice it is written from, such as units.api.run. */
  slice: string;
  description: string;
  /** The facts table, one line per row with its header and divider. */
  table: string;
  /** The maintained part a new file starts with. */
  procedure: string;
}

/**
 * Where a skill's file lives: at the repo root, so every session in the repo loads it (the owner's call,
 * redesign-gaps D12). The one place that decides it.
 */
export function skillFile(root: string, spec: Pick<SkillSpec, "name" | "unit">): string {
  return join(root, ".claude", "skills", spec.name, "SKILL.md");
}

/** The folder every skill file sits in, for finding orphans; follows skillFile. */
const skillsDir = (root: string) => join(root, ".claude", "skills");

const has = (v: unknown): boolean =>
  v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && !v.length) && !(typeof v === "object" && !Array.isArray(v) && !Object.keys(v as object).length);

/** A value as one table cell: lists joined, maps as k=v, in a code span, pipes escaped. */
function cell(v: unknown): string {
  const text = Array.isArray(v) ? v.map(String).join(", ")
    : typeof v === "object" && v !== null ? Object.entries(v).map(([k, x]) => `${k}=${String(x)}`).join(", ")
    : String(v);
  const flat = text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
  return flat.includes("`") ? flat : `\`${flat}\``;
}

function table(head: string[], rows: string[][]): string {
  return [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

/** Two-column facts: each labelled leaf that holds a value. */
function facts(node: unknown, leaves: [string, string][]): string | undefined {
  const rows = leaves.filter(([path]) => has(getPath((node ?? {}) as Tree, path))).map(([path, label]) => [label, cell(getPath(node as Tree, path))]);
  return rows.length ? table(["Fact", "Value"], rows) : undefined;
}

const headings = (...h: string[]) => `\n\n${h.map((x) => `## ${x}`).join("\n\n")}\n`;

const RUN_LEAVES: [string, string][] = [
  ["prerequisites", "Prerequisites"], ["setup", "Setup"], ["build", "Build"], ["config", "Config"], ["launch", "Launch"],
  ["ready.url", "Ready URL"], ["ready.check", "Ready check"], ["driver.surface", "Surface"], ["driver.command", "Driver"],
  ["driver.sign_in", "Sign in"], ["driver.seed", "Seed"],
  ["browser.as", "Test user"], ["browser.check.call", "Test browser check"], ["browser.check.expect", "Test browser expect"],
];
const CHECK_LEAVES: [string, string][] = [["call", "Call"], ["expect", "Expect"]];

/** Every skill the profile's values call for, units first in profile order, then the project's. */
export function skillSpecs(values: Values): SkillSpec[] {
  const out: SkillSpec[] = [];
  for (const [unit, u] of Object.entries(unitsOf(values))) {
    const run = facts(u.run, RUN_LEAVES);
    if (run) out.push({
      name: `run-${unit}`, unit, slice: `units.${unit}.run`, table: run,
      description: `Run, start, build, launch and drive the ${unit} unit, and wait until it is ready. Use when asked to run, start, build, launch, serve, screenshot or try ${unit}.`,
      procedure: headings("Run (agent path)", "Gotchas", "Troubleshooting"),
    });
    const deploy = facts(getPath(u, "deploy.check"), CHECK_LEAVES);
    if (deploy) out.push({
      name: `deploy-${unit}`, unit, slice: `units.${unit}.deploy.check`, table: deploy,
      description: `Deploy the ${unit} unit and check the deploy reached it. Use when asked to deploy, release, ship or roll out ${unit}, or what version of it is deployed.`,
      procedure: headings("Deploy", "Gotchas", "Troubleshooting"),
    });
    const kinds = OBSERVE_KINDS.filter((k) => ["call", "expect"].some((l) => has(getPath(u, `observe.${k}.check.${l}`))));
    if (kinds.length) out.push({
      name: `observe-${unit}`, unit, slice: `units.${unit}.observe`,
      table: table(["Signal", "Call", "Expect"], kinds.map((k) => [k, ...["call", "expect"].map((l) => { const v = getPath(u, `observe.${k}.check.${l}`); return has(v) ? cell(v) : ""; })])),
      description: `Observe the ${unit} unit where it runs, through its logs, traces, metrics or flags. Use when asked for ${unit}'s logs, traces, metrics or flags, or to observe, monitor or debug ${unit} in its deployed environment.`,
      procedure: headings("Observe", "Gotchas", "Troubleshooting"),
    });
  }
  if (has(values["tickets.adapter"])) out.push({
    name: "tickets", slice: "tickets.adapter", table: table(["Fact", "Value"], [["Adapter", cell(values["tickets.adapter"])]]),
    description: "Read and update this project's tickets through its ticket adapter. Use when asked to open, read, update, move, block or link a ticket or issue.",
    procedure: headings("Use the tickets", "Gotchas", "Troubleshooting"),
  });
  const project: [string, string, string, string][] = [
    ["docs", "docs.check", "Read the team's documents. Use when asked to find, read, search or cite a doc, spec, design or page the team keeps.", "Read the docs"],
    ["source-control", "source_control.check", "Reach this project's repository on GitHub with the access ob needs. Use when asked to push, open or review a pull request, merge, or check repo access.", "Work with the repository"],
  ];
  for (const [name, slice, description, first] of project) {
    const rows = CHECK_LEAVES.filter(([l]) => has(values[`${slice}.${l}`])).map(([l, label]) => [label, cell(values[`${slice}.${l}`])]);
    if (rows.length) out.push({ name, slice, table: table(["Fact", "Value"], rows), description, procedure: headings(first, "Gotchas", "Troubleshooting") });
  }
  return out;
}

/** The generated part of a file: frontmatter, then the marked block, ending at the end marker. */
export function header(spec: SkillSpec, description = spec.description): string {
  return `---\nname: ${spec.name}\ndescription: ${yamlLine(description)}\n---\n${START}${spec.slice}${START_TAIL}\n${spec.table}\n${END}`;
}

/** A string as a one-line YAML value: plain when that reads back the same, else double-quoted. */
function yamlLine(s: string): string {
  return /^[A-Za-z][^\n]*$/.test(s) && !/: | #|:$|\s$/.test(s) ? s : JSON.stringify(s);
}

/** The description in a file's leading frontmatter, when it has a non-empty one. */
export function ownDescription(text: string): string | undefined {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/);
  if (!m) return undefined;
  try {
    const d = (parse(m[1]!) as { description?: unknown } | null)?.description;
    return typeof d === "string" && d.trim() ? d.trim() : undefined;
  } catch {
    // Claude Code reads a frontmatter that strict YAML refuses, such as an unquoted colon in a description.
    const line = m[1]!.match(/^description:[ \t]*(.+)$/m)?.[1]?.trim();
    return line || undefined;
  }
}

/** The text after a file's leading frontmatter, or the whole text when it has none. */
function withoutFrontmatter(text: string): string {
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/);
  return m ? text.slice(m[0].length) : text;
}

const count = (text: string, s: string) => text.split(s).length - 1;

export type Applied = { kind: "managed" | "adopted"; text: string } | { kind: "refused"; reason: string };

/**
 * A file's text with a new header: the frontmatter and marked block replaced, everything after the end
 * marker kept byte for byte. A file with no markers is adopted; damaged markers are refused.
 */
export function applyHeader(text: string, head: string): Applied {
  const starts = count(text, START);
  const ends = count(text, END);
  if (!starts && !ends) {
    const body = withoutFrontmatter(text);
    return { kind: "adopted", text: `${head}\n${body.startsWith("\n") ? "" : "\n"}${body}` };
  }
  if (starts !== 1 || ends !== 1) return { kind: "refused", reason: starts === 0 ? "the start marker is missing" : ends === 0 ? "the end marker is missing" : "a marker appears more than once" };
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  if (e < s) return { kind: "refused", reason: "the end marker comes before the start marker" };
  if (!text.slice(s, e).includes(START_TAIL)) return { kind: "refused", reason: "the start marker is cut short" };
  if (withoutFrontmatter(text.slice(0, s)).trim()) return { kind: "refused", reason: "text sits between the frontmatter and the start marker" };
  return { kind: "managed", text: head + text.slice(e + END.length) };
}

export type SyncStatus = "written" | "updated" | "unchanged" | "adopted" | "refused" | "orphaned" | "missing" | "stale";

export interface SyncLine { status: SyncStatus; file: string; reason?: string }

export interface SyncOptions extends LoadOptions {
  /** The folder skills are written under; the profile directory's parent by default. */
  root?: string;
  /** Write nothing; report missing, stale and refused files. */
  check?: boolean;
  /** Only the skills this keeps, by name and unit (undefined for a project skill). */
  only?: (name: string, unit: string | undefined) => boolean;
  /** How a header is put on a file. Tests swap it to prove the procedure check has teeth. */
  apply?: (text: string, head: string) => Applied;
}

/** The unit a generated file's start marker names, or undefined for a project slice. */
function sliceUnit(text: string): string | undefined {
  const m = text.match(/<!-- ob:generated from \.ouroboros\/profile\.yaml units\.([^.;\s]+)/);
  return m?.[1];
}

/**
 * Writes (or, with check, compares) every skill the profile calls for, and the VMs its units claim into the env spec,
 * and names generated skills it no longer does.
 */
export function syncSkills(opts: SyncOptions = {}): SyncLine[] {
  const profile = loadProfile(opts);
  const root = opts.root ?? dirname(profile.dir);
  const keep = opts.only ?? (() => true);
  const apply = opts.apply ?? applyHeader;
  const lines: SyncLine[] = [];
  const specs = skillSpecs(profile.values).filter((s) => keep(s.name, s.unit));
  const expected = new Set(skillSpecs(profile.values).map((s) => skillFile(root, s)));
  for (const spec of specs) {
    const file = skillFile(root, spec);
    const shown = relative(root, file);
    if (!existsSync(file)) {
      const head = header(spec);
      if (!opts.check) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, head + spec.procedure); }
      lines.push({ status: opts.check ? "missing" : "written", file: shown });
      continue;
    }
    const before = readFileSync(file, "utf8");
    const head = header(spec, ownDescription(before));
    const r = apply(before, head);
    if (r.kind === "refused") { lines.push({ status: "refused", file: shown, reason: r.reason }); continue; }
    if (r.text === before) { lines.push({ status: "unchanged", file: shown }); continue; }
    if (!opts.check) writeFileSync(file, r.text);
    lines.push({ status: opts.check ? "stale" : r.kind === "adopted" ? "adopted" : "updated", file: shown });
  }
  const dir = skillsDir(root);
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name, "SKILL.md");
      if (expected.has(file) || !existsSync(file)) continue;
      const text = readFileSync(file, "utf8");
      if (!text.includes(START)) continue;
      // A check skill written before schema 8 keeps the block of its dropped slice: it is the unit's own file now.
      if (/units\.[^.;\s]+\.checks;/.test(text)) continue;
      const unit = sliceUnit(text);
      if (!keep(name, unit)) continue;
      lines.push({ status: "orphaned", file: relative(root, file), reason: unit ? `its slice is empty or unit ${unit} is gone; not deleted` : "its slice is empty; not deleted" });
    }
  }
  lines.push(...syncClaims(profile.values, root, opts.check));
  return lines;
}

export const renderSync = (l: SyncLine) => `${l.status}  ${l.file}${l.reason ? `  (${l.reason})` : ""}`;

/** Whether a sync fails a check: a missing, stale or refused file. */
export const syncFails = (lines: SyncLine[]) => lines.some((l) => l.status === "missing" || l.status === "stale" || l.status === "refused");

/** The skills an `ob profile set` of a path affects, or undefined when it affects none. */
export function skillsAffectedBy(path: string): SyncOptions["only"] | undefined {
  if (path === "units") return (_n, unit) => unit !== undefined;
  const m = path.match(/^units\.([^.]+)/);
  if (m) return m[1] === "notes" ? undefined : (_n, unit) => unit === m[1];
  if (path === "tickets.adapter") return (n, unit) => !unit && n === "tickets";
  if (path === "docs.check" || path.startsWith("docs.check.")) return (n, unit) => !unit && n === "docs";
  if (path === "source_control.check" || path.startsWith("source_control.check.")) return (n, unit) => !unit && n === "source-control";
  return undefined;
}
