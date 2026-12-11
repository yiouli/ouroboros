/**
 * The rule check of `ob prose check` (docs/writing-style/implementation.md, "The rule check"): the
 * few wording rules a script gets right, run on any Markdown text in an instant. Everything else
 * about whether a reader can follow a message is the outside reader's job.
 *
 * The walker skips fenced code, inline code, block quotes, link targets, bare URLs, HTML comments,
 * table separator rows, and a `## Proof` section that holds ob's proof marker, which `ob proof
 * write` generates.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pluginRoot } from "./mcpconfig.js";

export const RULES = ["word", "pointer", "inside", "dash", "label", "arrow", "long"] as const;
export type Rule = (typeof RULES)[number];

export interface Hit { line: number; rule: Rule; text: string; message: string }

export interface Words { words: Record<string, string>; labels: string[] }

export const WORDS_FILE = "guidance/writing/words.md";
/** A sentence longer than this many words is flagged. It is about one sentence, never a message's size. */
export const LONG_SENTENCE = 40;

/** ob's word list and layout labels, from words.md in the plugin. A missing file gives empty lists. */
export function loadWords(root = pluginRoot()): Words {
  const file = join(root, WORDS_FILE);
  const out: Words = { words: {}, labels: [] };
  if (!existsSync(file)) return out;
  let section = "";
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (raw.startsWith("## ")) { section = raw.slice(3).trim().toLowerCase(); continue; }
    if (!raw.trim().startsWith("|") || /^\s*\|\s*:?-{3,}/.test(raw)) continue;
    const cells = raw.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    const cell = (c: string | undefined) => (c ?? "").replace(/^`(.*)`$/, "$1").trim();
    if (section.startsWith("in-house words")) {
      const term = cell(cells[0]);
      if (!term || term.toLowerCase() === "term") continue;
      out.words[term.toLowerCase()] = cell(cells[1]);
    } else if (section.startsWith("layout labels")) {
      const label = cell(cells[0]);
      if (label && label !== "Label") out.labels.push(label);
    }
  }
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A word that reads as the verb of a clause after a pointer, as in "Row 6.2 says". */
const VERBS = new Set(["is", "was", "are", "were", "has", "had", "have", "does", "did", "do", "can", "will", "would", "should", "must", "may", "might", "could", "said", "says", "asks", "adds", "holds", "sends", "gives", "makes", "shows", "lists", "needs", "covers", "keeps", "builds", "runs", "decides", "puts", "goes", "went", "came", "comes", "takes", "took"]);
const NOT_VERBS = new Set(["this", "its", "his", "as", "us", "plus", "thus", "yes", "always", "towards", "versus", "perhaps", "whereas", "series", "news", "needs", "is"].filter((w) => !VERBS.has(w)));
const isVerb = (w: string) => VERBS.has(w) || (!NOT_VERBS.has(w) && !/ss$/.test(w) && /^[a-z]{3,}(?:s|ed)$/.test(w));

/** A line whose only job is to say where things are. */
const WHERE_LINE = /^\s*(?:[-*+]\s+|\d+\.\s+)?(?:\*\*)?(?:see|link|links|more in|details in|where)\b/i;

const POINTER = /(?:\b(?:row|section|step|task|increment|version)s?\s+|§\s*)(\d+(?:\.\d+)*)(?:('s|’s)|\s+([A-Za-z]+))?/gi;
const COMMENT_ID = /(?<![\w.#/-])\d{6,}(?![\w])/g;
const INSIDE: [RegExp, string][] = [
  [/\b[GN]\d{1,2}\b/g, "a goal or need label from a design"],
  [/\bthis session\b|\bas discussed\b|\bearlier draft\b|\bfirst attempt\b|\bdogfood(?:ed|ing)?\b/gi, "a reference to the work rather than to what it produced"],
];

interface Line { n: number; raw: string; text: string; kind: "para" | "list" | "table" | "heading" | "blank" }

/** The lines the rules read, each with its prose text cleaned of code, links and comments. */
function walk(source: string): Line[] {
  const raw = source.replace(/\r\n?/g, "\n").split("\n");
  const skip = new Set<number>();
  // The Proof section ob proof write generates, from its heading to the next "## " heading.
  for (let i = 0; i < raw.length; i++) {
    if (!/^##\s+Proof\s*$/.test(raw[i]!)) continue;
    let j = i + 1;
    while (j < raw.length && !/^##\s/.test(raw[j]!)) j++;
    if (raw.slice(i, j).some((l) => l.includes("ob-proof v1"))) for (let k = i; k < j; k++) skip.add(k);
    i = j - 1;
  }
  const out: Line[] = [];
  let fence = false;
  let comment = false;
  let block: "para" | "list" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i]!;
    const n = i + 1;
    if (/^\s*(```|~~~)/.test(r)) { fence = !fence; block = null; continue; }
    if (fence || skip.has(i)) { block = null; continue; }
    let t = r;
    if (comment) {
      const end = t.indexOf("-->");
      if (end < 0) continue;
      t = t.slice(end + 3);
      comment = false;
    }
    t = t.replace(/<!--[\s\S]*?-->/g, " ");
    const open = t.indexOf("<!--");
    if (open >= 0) { t = t.slice(0, open); comment = true; }
    if (/^\s*>/.test(t)) { block = null; continue; }
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(t) && t.includes("-")) continue;
    t = t
      .replace(/`[^`]*`/g, " ")
      .replace(/\]\([^)]*\)/g, "]")
      .replace(/<https?:[^>]*>/g, " ")
      .replace(/https?:\/\/\S+/g, " ");
    let kind: Line["kind"];
    if (!t.trim()) { kind = "blank"; block = null; }
    else if (/^\s*#{1,6}\s/.test(t)) { kind = "heading"; block = null; }
    else if (/^\s*\|/.test(t)) { kind = "table"; block = null; }
    else if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(t)) { kind = "list"; block = "list"; }
    else if (block === "list" && /^\s+\S/.test(r)) kind = "list";
    else { kind = block === "list" ? "list" : "para"; if (kind === "para") block = "para"; }
    out.push({ n, raw: r, text: t, kind });
  }
  return out;
}

/** Whether position `at` of `s` lies inside parentheses. */
const inParens = (s: string, at: number) => {
  let depth = 0;
  for (let i = 0; i < at; i++) { if (s[i] === "(") depth++; else if (s[i] === ")" && depth > 0) depth--; }
  return depth > 0;
};

function lineHits(l: Line, words: Words, want: (r: Rule) => boolean): Hit[] {
  const hits: Hit[] = [];
  const t = l.text;
  const add = (rule: Rule, message = l.raw.trim()) => hits.push({ line: l.n, rule, text: l.raw, message });
  if (want("word")) {
    for (const [term, say] of Object.entries(words.words)) {
      const re = new RegExp(`(?<![A-Za-z0-9_])${escape(term)}(?![A-Za-z0-9_])`, "i");
      const m = re.exec(t);
      if (m) add("word", `"${m[0]}": say "${say}" instead, in: ${l.raw.trim()}`);
    }
  }
  if (want("pointer") && !WHERE_LINE.test(t)) {
    let found = false;
    for (const m of t.matchAll(POINTER)) {
      if (inParens(t, m.index ?? 0)) continue;
      if (m[2] || (m[3] && isVerb(m[3].toLowerCase()))) { found = true; break; }
    }
    if (!found) for (const m of t.matchAll(COMMENT_ID)) if (!inParens(t, m.index ?? 0)) { found = true; break; }
    if (found) add("pointer");
  }
  if (want("inside")) for (const [re] of INSIDE) { re.lastIndex = 0; if (re.test(t)) { add("inside"); break; } }
  if (want("dash") && (/[—–]/.test(t) || /[A-Za-z0-9,.)]\s+--?\s+[A-Za-z0-9(]/.test(t) || /[A-Za-z]--[A-Za-z]/.test(t))) add("dash");
  if (want("label") && l.kind !== "heading") {
    const s = t.replace(/^\s*(?:(?:[-*+>]|\d+\.)\s+)?(?:\*\*)?/, "");
    const c = s.indexOf(":");
    if (c > 0 && /^[A-Z]/.test(s) && /^(?:\*\*)?\s+[A-Za-z0-9]/.test(s.slice(c + 1))) {
      const label = s.slice(0, c).replace(/\*/g, "");
      if (/^[A-Za-z][A-Za-z\s]*$/.test(label) && label.trim().split(/\s+/).length <= 3 && !words.labels.includes(label.trim())) add("label");
    }
  }
  if (want("arrow") && (/[→⇒⟶]/.test(t) || /[\w)"'`]\s*(?:->|=>)\s*[\w("'`]/.test(t))) add("arrow");
  return hits;
}

/** Sentences of more than LONG_SENTENCE words in a paragraph, each reported on the line it starts on. */
function longHits(para: Line[]): Hit[] {
  const starts: number[] = [];
  let joined = "";
  for (const l of para) { starts.push(joined.length); joined += l.text.trim() + " "; }
  const lineAt = (pos: number) => { let k = 0; while (k + 1 < starts.length && starts[k + 1]! <= pos) k++; return para[k]!; };
  const hits: Hit[] = [];
  let from = 0;
  const ends = [...joined.matchAll(/[.?!]["')\]]?\s+(?=[A-Z"'`(\[]|$)/g)].map((m) => (m.index ?? 0) + m[0].length);
  if (!ends.length || ends[ends.length - 1]! < joined.length) ends.push(joined.length);
  for (const end of ends) {
    const sentence = joined.slice(from, end).trim();
    const count = sentence ? sentence.split(/\s+/).length : 0;
    if (count > LONG_SENTENCE) {
      const l = lineAt(from + (joined.slice(from).length - joined.slice(from).trimStart().length));
      hits.push({ line: l.n, rule: "long", text: l.raw, message: `${count} words, in the sentence that starts: ${sentence.split(/\s+/).slice(0, 8).join(" ")}` });
    }
    from = end;
  }
  return hits;
}

export interface CheckOptions { only?: string[]; extraWords?: Record<string, string>; words?: Words }

/** Every hit of the rule check on a Markdown text, in line order. */
export function checkProse(source: string, opts: CheckOptions = {}): Hit[] {
  const base = opts.words ?? loadWords();
  const words: Words = { labels: base.labels, words: { ...base.words } };
  for (const [k, v] of Object.entries(opts.extraWords ?? {})) words.words[k.toLowerCase()] = v;
  const want = (r: Rule) => !opts.only?.length || opts.only.includes(r);
  const lines = walk(source);
  const hits: Hit[] = [];
  for (const l of lines) if (l.kind !== "blank") hits.push(...lineHits(l, words, want));
  if (want("long")) {
    let para: Line[] = [];
    const flush = () => { if (para.length) hits.push(...longHits(para)); para = []; };
    let prev = 0;
    for (const l of lines) {
      if (l.kind === "para" && l.n === prev + 1 && para.length) para.push(l);
      else { flush(); if (l.kind === "para") para.push(l); }
      prev = l.n;
    }
    flush();
  }
  return hits.sort((a, b) => a.line - b.line);
}
