/**
 * `ob skills sync [--check]`: the per-project skills rendered from their templates and the profile
 * (docs/ob/skill-templates.md on ob-records; before it, docs/ob-hello/rework-plan.md §2). Each skill ob generates has a
 * template at .ouroboros/skills/<name>/SKILL.md, which names profile values as {{profile:<path>}}, and is rendered
 * to .claude/skills/<name>/SKILL.md. A skill with a profile slice renders as generated frontmatter, a generated
 * block of the slice's facts between two markers, then the template's body; a check-<unit> skill renders as its
 * whole template.
 *
 * A generated skill with no template gets one from its current file, minus the generated block, so the first
 * render gives back the same bytes. A file whose markers are damaged, or a template whose placeholder names a
 * value the profile lacks, a value that is not one value, or a personal setting, is refused and never written.
 * A generated skill whose slice is now empty, or whose unit is gone, is reported as orphaned and never deleted.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parse } from "yaml";
import { FIELDS, OBSERVE_KINDS } from "./schema.js";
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

/** Where a skill's template lives, beside the profile. */
export const templateFile = (root: string, name: string) => join(root, ".ouroboros", "skills", name, "SKILL.md");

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
}

/** The unit a generated file's start marker names, or undefined for a project slice. */
function sliceUnit(text: string): string | undefined {
  const m = text.match(/<!-- ob:generated from \.ouroboros\/profile\.yaml units\.([^.;\s]+)/);
  return m?.[1];
}

const PLACEHOLDER = /\{\{profile:([^{}\s]+)\}\}/g;

/** The value a dotted path names: a field's own value, or one inside a field that holds a tree, such as units. */
function profileValue(values: Values, path: string): { value: unknown; personal: boolean } {
  if (path in values) return { value: values[path], personal: !!FIELDS[path]?.personal };
  const field = Object.keys(values).find((k) => path.startsWith(`${k}.`));
  if (!field) return { value: undefined, personal: false };
  return { value: getPath(values[field] as Tree, path.slice(field.length + 1)), personal: !!FIELDS[field]?.personal };
}

/** A template's text with each {{profile:<path>}} filled, or why it can't be. */
export function fill(text: string, values: Values): { text: string } | { refused: string } {
  const problems: string[] = [];
  const out = text.replace(PLACEHOLDER, (whole, path: string) => {
    const { value, personal } = profileValue(values, path);
    if (personal) problems.push(`${whole} is a personal setting, which a committed skill must not carry`);
    else if (!has(value)) problems.push(`${whole} names a value the profile doesn't set`);
    else if (["string", "number", "boolean"].includes(typeof value)) return String(value);
    else if (Array.isArray(value) && value.every((x) => ["string", "number", "boolean"].includes(typeof x))) return value.join(", ");
    else problems.push(`${whole} names more than one value`);
    return whole;
  });
  return problems.length ? { refused: problems.join("; ") } : { text: out };
}

/** The frontmatter a template starts with. */
const frontmatter = (name: string, description: string) => `---\nname: ${name}\ndescription: ${yamlLine(description)}\n---\n`;

/** A template made from a skill file ob wrote before templates: the file without its generated block. */
export function templateFrom(text: string, spec: SkillSpec | undefined): { text: string } | { refused: string } {
  if (!spec) return { text };
  const r = applyHeader(text, "");
  if (r.kind === "refused") return { refused: r.reason };
  return { text: frontmatter(spec.name, ownDescription(text) ?? spec.description) + r.text };
}

/** What a filled template renders to: the generated header and the template's body, or the whole template. */
export function render(filled: string, spec: SkillSpec | undefined): string {
  return spec ? header(spec, ownDescription(filled)) + withoutFrontmatter(filled) : filled;
}

/**
 * Renders (or, with check, compares) every skill the profile calls for and the check-<unit> skill of each unit,
 * making a template for each that has none, writes the VMs its units claim into the env spec, and names generated
 * skills it no longer calls for.
 */
export function syncSkills(opts: SyncOptions = {}): SyncLine[] {
  const profile = loadProfile(opts);
  const root = opts.root ?? dirname(profile.dir);
  const lines: SyncLine[] = [];
  const specs = skillSpecs(profile.values);
  const names = [...specs.map((s) => ({ name: s.name, spec: s as SkillSpec | undefined })), ...Object.keys(unitsOf(profile.values)).map((u) => ({ name: `check-${u}`, spec: undefined }))];
  const expected = new Set(specs.map((s) => skillFile(root, s)));
  const write = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  for (const { name, spec } of names) {
    const file = skillFile(root, { name });
    const shown = relative(root, file);
    const tFile = templateFile(root, name);
    const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    let template: string;
    let made = false;
    if (existsSync(tFile)) template = readFileSync(tFile, "utf8");
    else {
      if (before === undefined && !spec) continue;
      const t = before === undefined ? { text: frontmatter(name, spec!.description) + spec!.procedure } : templateFrom(before, spec);
      if ("refused" in t) { lines.push({ status: "refused", file: shown, reason: t.refused }); continue; }
      template = t.text;
      made = true;
      if (!opts.check) write(tFile, template);
      lines.push({ status: opts.check ? "missing" : "written", file: relative(root, tFile) });
    }
    const filled = fill(template, profile.values);
    if ("refused" in filled) { lines.push({ status: "refused", file: shown, reason: `its template ${filled.refused}` }); continue; }
    const text = render(filled.text, spec);
    if (text === before) { lines.push({ status: "unchanged", file: shown }); continue; }
    if (!opts.check) write(file, text);
    const status: SyncStatus = before === undefined ? (opts.check ? "missing" : "written")
      : opts.check ? "stale" : made && spec && !before.includes(START) ? "adopted" : "updated";
    lines.push({ status, file: shown });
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
      lines.push({ status: "orphaned", file: relative(root, file), reason: unit ? `its slice is empty or unit ${unit} is gone; not deleted` : "its slice is empty; not deleted" });
    }
  }
  lines.push(...syncClaims(profile.values, root, opts.check));
  return lines;
}

export const renderSync = (l: SyncLine) => `${l.status}  ${l.file}${l.reason ? `  (${l.reason})` : ""}`;

/** Whether a sync fails a check: a missing, stale or refused file. */
export const syncFails = (lines: SyncLine[]) => lines.some((l) => l.status === "missing" || l.status === "stale" || l.status === "refused");
