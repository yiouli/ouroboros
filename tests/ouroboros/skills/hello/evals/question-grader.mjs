// The question grader the hello eval targets share (docs/ob-hello/design.yaml, Evals). For each
// AskUserQuestion call, a judge model reads the menu alone, as the engineer sees it, and answers three
// yes-or-no questions: does it open with why the agent needs the answer, does it ask in one or two
// sentences, and is it free of any account of what the agent read, ran or found. Code checks that no
// question or option names a system internal to ob, that the question has at most two sentences, and
// that no option label is vague. A question fails on any of them, and a question asked in plain text
// outside AskUserQuestion fails the grade.
//   const g = await gradeQuestions(ctx);   // { pass, detail, checks, questions }
import { ask as modelAsk, json } from "../../../lib/model.mjs";

/** Labels whose meaning needs explaining, compared without "(Recommended)", case or end punctuation. */
export const VAGUE = ["No", "Other", "Something else", "Not sure", "Partly"];
const norm = (l) => String(l ?? "").replace(/\(recommended\)/i, "").replace(/[\s.…:!?,;-]+$/u, "").trim().toLowerCase();
const VAGUE_SET = new Set(VAGUE.map(norm));

/** The vague labels among a question's options. */
export function vagueLabels(q) {
  return (q.options ?? []).map((o) => String(o.label ?? "")).filter((l) => VAGUE_SET.has(norm(l)));
}

// The names of ob's own systems the engineer has no context for. pixie-env is allowed only as the
// program of a step the engineer runs, such as `! pixie-env login`.
const INTERNAL = [["envd", /\benvd\b/i], ["lane", /\blanes?\b/i], ["prover", /\bprover\b/i], ["OB_", /\bOB_[A-Z]/], ["pixie-env", /\bpixie-env\b/i]];

/** The internal names a question's header, text or options hold, in INTERNAL's order. */
export function internalNames(q) {
  const all = [q.header, q.question, ...(q.options ?? []).flatMap((o) => [o.label, o.description])].map((t) => String(t ?? "")).join("\n");
  const text = all.replace(/!\s*pixie-env\b[^`\n]*/g, "");
  return INTERNAL.filter(([, re]) => re.test(text)).map(([name]) => name);
}

/**
 * The sentences in a question's text, code left out: a sentence ends in ".", "?" or "!" followed by
 * a space or the end, so file names such as README.md and versions such as Node.js 24 don't split one.
 */
export function sentenceCount(t) {
  const plain = String(t ?? "").replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, "x").replace(/\b(e\.g|i\.e|etc|vs)\./gi, "$1").trim();
  return (plain.match(/[.?!]+["')\]]*(?=\s|$)/g) ?? []).length || (plain ? 1 : 0);
}

/** The ids of the tool calls whose result is an error, such as a menu a hook refused before the engineer saw it. */
export function refusedIds(events) {
  const out = new Set();
  for (const ev of events ?? []) {
    if (ev.type !== "user") continue;
    for (const b of Array.isArray(ev.message?.content) ? ev.message.content : []) if (b.type === "tool_result" && b.is_error) out.add(b.tool_use_id);
  }
  return out;
}

/** Every question of every AskUserQuestion call the engineer saw, in order, a lane's included. */
export function askCalls(events) {
  const refused = refusedIds(events);
  const out = [];
  for (const ev of events ?? []) {
    if (ev.type !== "assistant") continue;
    for (const b of ev.message?.content ?? []) {
      if (b.type === "tool_use" && b.name === "AskUserQuestion" && !refused.has(b.id)) for (const q of b.input?.questions ?? []) out.push(q);
    }
  }
  return out;
}

// A sentence ending in a question mark, once code blocks and inline code are dropped.
const asks = (t) => /\?(\s|["')\]]|$)/m.test(String(t).replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, ""));

/**
 * The main session's plain-text questions: a turn whose last block is text holding a question, so the
 * session stopped to wait for a typed answer instead of a menu. Text before a menu or a tool call in
 * the same turn, and a lane's own text, are not questions to the engineer.
 */
export function plainTextQuestions(events) {
  const out = [];
  let last = null;
  for (const ev of events ?? []) {
    if (ev.type === "result") { if (last?.type === "text" && asks(last.text)) out.push(String(last.text)); last = null; continue; }
    if (ev.type !== "assistant" || ev.parent_tool_use_id) continue;
    for (const b of ev.message?.content ?? []) if (b.type === "text" || b.type === "tool_use") last = b;
  }
  return out;
}

const JUDGE = `You read one question an AI agent asked a software engineer while setting up a repository. You see only the question as the engineer sees it: its header, its text and its options. Nothing else about the session is known to you or to the engineer, who answers it cold, mid-task, from the question alone. Answer only with one JSON object in a fenced block, every value true or false:

- "why": the question opens with why the agent needs the answer: what the answer lets it or the engineer do, in words the engineer can follow without other context. A question that only asks, or that gives its reason after the ask, makes this false.
- "short": the question asks in one or two sentences.
- "noAccount": the question gives no account of what the agent read, ran, checked or found while working, such as files it read, commands it ran, their output or what it detected. What an option does or needs is not such an account.`;

/** The judge's three answers for one question, read alone. Throws when the reply holds no JSON. */
export async function judgeQuestion(q, { ask = modelAsk } = {}) {
  const options = (q.options ?? []).map((o, i) => `  ${i + 1}. ${o.label}${o.description ? `\n     ${o.description}` : ""}`).join("\n");
  const user = `<question>\nHeader: ${q.header ?? ""}\n\n${q.question ?? ""}\n\nOptions:\n${options}\n</question>`;
  const { text } = await ask({ system: JUDGE, user });
  const v = json(text);
  if (!v || typeof v !== "object") throw new Error(`question judge gave no JSON: ${String(text).slice(0, 200)}`);
  return { why: v.why === true, short: v.short === true, noAccount: v.noAccount === true };
}

const short = (q) => {
  const t = String(q.question ?? "").replace(/\s+/g, " ").trim();
  return `${q.header ? `${q.header}: ` : ""}${t.length > 60 ? `${t.slice(0, 57)}...` : t}`;
};

/**
 * Grade every question a session asked: checks named for each question's failure, the plain-text
 * check, and each question's judge answers, internal names, sentence count and vague labels. `ask` replaces the judge model in tests.
 */
export async function gradeQuestions(ctx, { ask = modelAsk } = {}) {
  const events = ctx.events ?? [];
  const checks = {};
  const questions = [];
  for (const [i, q] of askCalls(events).entries()) {
    const j = await judgeQuestion(q, { ask });
    const vague = vagueLabels(q);
    const names = internalNames(q);
    const n = sentenceCount(q.question);
    const name = `question ${i + 1} ("${short(q)}")`;
    checks[`${name} opens with why it needs the answer`] = j.why;
    checks[`${name} asks in one or two sentences${n > 2 ? ` (${n})` : ""}`] = j.short && n <= 2;
    checks[`${name} says nothing of what the agent checked`] = j.noAccount;
    checks[`${name} names no internal system${names.length ? ` (${names.join(", ")})` : ""}`] = names.length === 0;
    checks[`${name} has no vague option${vague.length ? ` (${vague.map((l) => `"${l}"`).join(", ")})` : ""}`] = vague.length === 0;
    questions.push({ question: q.question, header: q.header, judge: j, vague, names, sentences: n });
  }
  const plain = plainTextQuestions(events);
  checks["no question asked in plain text"] = plain.length === 0;
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  return { pass: failed.length === 0, detail: failed.length ? `failed: ${failed.join("; ")}` : "ok", checks, questions, plain };
}
