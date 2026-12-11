/**
 * The design reader the graph sync uses to write each part of a design (docs/project-context/design.yaml,
 * "Graph model"): the parts of a design in either format, address resolution and the text hash.
 *
 * A part is addressed by names the design already holds, such as
 * `implementation / Environment state / Phases`. A design source (`design.yaml`) gives one part per
 * field and per subsystem; a single-file `design.md` gives them by its `Part 1: Review`,
 * `Part 1.N: <subsystem>`, `Part 2: Implementation`, `Part 3: Appendix` skeleton. Inside either,
 * every Markdown heading outside a code fence is a part under it, nested by heading level.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LineCounter, parseDocument } from "yaml";
import { designFields, splitNotes } from "@pixie/ob-cli/design";

export interface Part {
  /** The names from the top of the design down to this part, without the area. */
  address: string[];
  /** The design file, as the caller named it. */
  file: string;
  line: number;
  /** Everything under the address, footnote definitions left out. */
  text: string;
  hash: string;
  /** The number the heading carries, when it has one: `5.3`, `A.2`, or `Part 1.4`. */
  number?: string;
}

export type Resolved = Part | { dead: true; candidates: string[] };

// ---- names and addresses -----------------------------------------------------------------------

const NUMBER = /^(?:(\d+(?:\.\d+)*)\.?|([A-Z](?:\.\d+)+)\.?|([A-Z])\.)\s+(?=\S)/;

/** The number a heading starts with: `5.3`, `12`, `A.2` or `A`. */
function leadingNumber(title: string): string | undefined {
  const m = NUMBER.exec(title.trim());
  return m ? m[1] ?? m[2] ?? m[3] : undefined;
}

/** A heading as an address shows it: no leading number or appendix letter, no backticks, single spaces. */
export function displayName(title: string): string {
  const clean = (s: string) => s.replace(/`/g, "").replace(/\s+/g, " ").trim();
  const whole = clean(title);
  return clean(whole.replace(NUMBER, "")) || whole;
}

/** A name as addresses compare it: its display form, without regard to case. */
export const normalizeName = (name: string): string => displayName(name).toLowerCase();

/** An address's segments, split on a slash with a space on each side. */
export const splitAddress = (address: string): string[] => address.trim().split(/\s+\/\s+/).map((s) => s.trim()).filter(Boolean);
export const joinAddress = (segments: string[]): string => segments.join(" / ");

/** Whether `address` is `prefix` or sits under it, names compared as addresses compare them. */
export function atOrUnder(address: string[], prefix: string[]): boolean {
  return prefix.length <= address.length && prefix.every((s, i) => normalizeName(s) === normalizeName(address[i]!));
}

// ---- the hash ----------------------------------------------------------------------------------

/** Line ends as `\n`, trailing spaces cut from each line, blank lines cut from both ends. */
function normalizeText(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, ""));
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join("\n");
}

/** The first 16 hex characters of the SHA-256 of the normalized text, the length of the engine's other fingerprints. */
export function hashText(text: string): string {
  return createHash("sha256").update(normalizeText(text)).digest("hex").slice(0, 16);
}

// ---- Markdown ----------------------------------------------------------------------------------

interface Heading { level: number; title: string; index: number }

/** Every heading outside a code fence, with the index of its line. */
function headings(lines: string[]): Heading[] {
  const out: Heading[] = [];
  let fence: string | null = null;
  lines.forEach((line, index) => {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) { if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length) fence = null; return; }
    if (f) { fence = f[1]!; return; }
    const h = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (h && h[2]) out.push({ level: h[1]!.length, title: h[2], index });
  });
  return out;
}

/** The text from a heading's line to the next heading of the same or a higher level. */
function sectionText(lines: string[], heads: Heading[], k: number): string {
  const next = heads.slice(k + 1).find((h) => h.level <= heads[k]!.level);
  return lines.slice(heads[k]!.index, next ? next.index : lines.length).join("\n");
}

const withoutNotes = (text: string): string => normalizeText(text.includes("[^") ? splitNotes(text).body : text);

function part(address: string[], file: string, line: number, text: string, number?: string): Part {
  return { address, file, line, text, hash: hashText(text), ...(number ? { number } : {}) };
}

/**
 * The headings of one Markdown text as parts under `prefix`, nested by heading level. `lineOf`
 * turns the index of a line of `md` into its line in the file.
 */
function headingParts(md: string, prefix: string[], file: string, lineOf: (index: number, line: string) => number): Part[] {
  const lines = md.split("\n");
  const heads = headings(lines);
  const stack: { level: number; address: string[] }[] = [];
  return heads.map((h, k) => {
    while (stack.length && stack[stack.length - 1]!.level >= h.level) stack.pop();
    const address = [...(stack[stack.length - 1]?.address ?? prefix), displayName(h.title)];
    stack.push({ level: h.level, address });
    return part(address, file, lineOf(h.index, lines[h.index]!), withoutNotes(sectionText(lines, heads, k)), leadingNumber(h.title));
  });
}

// ---- a single-file design.md ------------------------------------------------------------------

const PART = /^Part\s+(\d+(?:\.\d+)*)\s*:\s*(.+)$/i;
const REVIEW_NAMES: [RegExp, string][] = [[/^problem$/, "problem"], [/^goals(?: and non-goals)?$/, "goals"], [/^solution$/, "solution"]];

function markdownParts(file: string, content: string): Part[] {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const heads = headings(lines);
  const skeleton = heads.some((h) => h.level === 2 && PART.exec(h.title)?.[1] === "1");
  const out: Part[] = [];
  const byPartNumber = new Map<string, string[]>();
  let stack: { level: number; address: string[] }[] = [];
  let inReview = false;
  heads.forEach((h, k) => {
    if (h.level === 1) { stack = []; inReview = false; return; }
    let address: string[];
    let number = leadingNumber(h.title);
    const m = h.level === 2 && skeleton ? PART.exec(h.title) : null;
    if (h.level === 2) {
      inReview = false;
      if (m) {
        const num = m[1]!;
        // "Part 1: Review" is the frame its headings sit in, never a part of its own.
        if (num === "1") { inReview = true; stack = []; return; }
        if (num === "2") address = ["implementation"];
        else if (num === "3") address = ["appendix"];
        else if (num.startsWith("1.")) address = [...(byPartNumber.get(num.replace(/\.\d+$/, "")) ?? ["solution"]), displayName(m[2]!)];
        else address = [displayName(h.title)];
        byPartNumber.set(num, address);
        number = `Part ${num}`;
      } else address = [displayName(h.title)];
      stack = [];
    } else {
      while (stack.length && stack[stack.length - 1]!.level >= h.level) stack.pop();
      let name = displayName(h.title);
      if (inReview && !stack.length) name = REVIEW_NAMES.find(([re]) => re.test(name.toLowerCase()))?.[1] ?? name;
      address = [...(stack[stack.length - 1]?.address ?? []), name];
    }
    stack.push({ level: h.level, address });
    out.push(part(address, file, h.index + 1, withoutNotes(sectionText(lines, heads, k)), number));
  });
  return out;
}

// ---- a design source ---------------------------------------------------------------------------

function sourceParts(file: string, content: string): Part[] {
  const lines = new LineCounter();
  const doc = parseDocument(content, { lineCounter: lines });
  const src: unknown = doc.errors.length ? null : doc.toJS();
  if (!src || typeof src !== "object" || Array.isArray(src)) return [];
  const raw = content.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim());
  /** The line of the first line equal to `text` at or after line `from`, or `from` when there is none. */
  const find = (text: string, from: number): number => { const i = raw.indexOf(text.trim(), Math.max(0, from - 1)); return i < 0 ? from : i + 1; };
  const out: Part[] = [];
  for (const field of designFields(src)) {
    // The overview and the name are summaries, never parts.
    if (field.key === "overview") continue;
    const [top, ...subsystems] = field.place.split(" › ");
    const address = [top!.toLowerCase(), ...subsystems.map(displayName)];
    const body = field.body.includes("[^") ? splitNotes(field.body).body : field.body;
    // The field's value starts at its key's node; its first line of text follows the block indicator.
    const node = doc.getIn(field.key.split(/[.[\]]+/).filter(Boolean).map((k) => (/^\d+$/.test(k) ? Number(k) : k)), true) as { range?: [number, number, number] } | undefined;
    const start = node?.range ? lines.linePos(node.range[0]).line : 1;
    const line = find(body.split("\n").find((l) => l.trim()) ?? "", start);
    out.push(part(address, file, line, normalizeText(body)));
    out.push(...headingParts(body, address, file, (_i, text) => find(text, line)));
  }
  return out;
}

// ---- the reader --------------------------------------------------------------------------------

const isSource = (file: string) => /\.ya?ml$/i.test(file);

/** The parts of a design from its text: a design source when the file is YAML, else a single-file design. */
export function parseDesign(file: string, content: string): Part[] {
  return isSource(file) ? sourceParts(file, content) : markdownParts(file, content);
}

/** The parts of the design at `file`, which is read under `root`. */
export function readDesign(file: string, root = ""): Part[] {
  return parseDesign(file, readFileSync(join(root, file), "utf8"));
}

/**
 * The part at an address, or a dead address with its nearest candidates. An address two sibling
 * parts match is dead too, and its candidates name both.
 */
export function resolvePart(parts: Part[], address: string): Resolved {
  const want = splitAddress(address);
  const same = (p: Part, n: number) => p.address.length === n && atOrUnder(p.address, want.slice(0, n));
  for (let n = 1; n <= want.length; n++) {
    const found = parts.filter((p) => same(p, n));
    if (found.length > 1) return { dead: true, candidates: found.map((p) => `${joinAddress(p.address)} (${p.file}:${p.line})`) };
    if (found.length === 1 && n === want.length) return found[0]!;
    if (found.length === 0) {
      // The nearest names: a part of that name elsewhere, then what the deepest live prefix holds.
      const last = normalizeName(want[want.length - 1]!);
      const moved = parts.filter((p) => normalizeName(p.address[p.address.length - 1]!) === last);
      const siblings = parts.filter((p) => p.address.length === n && atOrUnder(p.address, want.slice(0, n - 1)));
      return { dead: true, candidates: [...new Set([...moved, ...siblings.slice(0, 12)].map((p) => joinAddress(p.address)))] };
    }
  }
  return { dead: true, candidates: [] };
}
