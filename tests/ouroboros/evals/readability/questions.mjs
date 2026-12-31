// What a reader learns from a message: QuestEval's recall with equal weights (arXiv 2103.12693, sections 3 and 4.2).
// A model picks the names and nouns a summary of the work must contain and writes a question for each. It answers
// every question from the work, and a question it gets wrong there is dropped. Then it answers from the message
// alone, three times, since one round of answers can differ from the next: their mean stands in for the probability
// that a question can be answered, which the paper reads from its own model. The score is the mean over the questions.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL, ask, json } from "../../lib/model.mjs";

const COUNT = 20;
const ROUNDS = 3;
const WRITE = `You write factoid questions about a piece of work, to test whether a message about it tells its reader what matters.

Pick up to ${COUNT} named entities and nouns that a five-sentence summary of the text would have to contain: what was wrong or missing, what changed, for whom, and what decides whether it works. For each, write one question whose only correct answer is that entity or noun, copied word for word from the text and as short as possible. A question must make sense to someone who has not seen the text, and must not give its answer away.

Reply with one JSON object and nothing else: {"questions": [{"q": "<question>", "a": "<answer>"}]}`;
const ANSWER = `You answer questions from a text, using nothing but that text. Answer each with the shortest span of the text that answers it, copied word for word. When the text does not hold the answer, answer null.

Reply with one JSON object and nothing else, with one answer for every question, in order: {"answers": ["<answer>" or null]}`;

async function reply(system, user, field) {
  const { text } = await ask({ system, user });
  const list = json(text)?.[field];
  if (!Array.isArray(list)) throw new Error(`the model's reply has no ${field}: ${text.slice(0, 200)}`);
  return list;
}

async function answers(text, questions) {
  const list = await reply(ANSWER, `<text>\n${text}\n</text>\n\n${questions.map((q, i) => `${i + 1}. ${q.q}`).join("\n")}`, "answers");
  if (list.length !== questions.length) throw new Error(`the model answered ${list.length} of ${questions.length} questions`);
  return list;
}

// SQuAD's normal form, which QuestEval's answers are compared in: no case, marks or articles.
const plain = (s) => String(s).toLowerCase().replace(/[^\w\s]/g, "").replace(/\b(a|an|the)\b/g, " ").split(/\s+/).filter(Boolean).join(" ");

/** The questions about a piece of work, kept in `cache` so that every run asks the same ones. */
export async function questionsFor(work, cache) {
  const file = join(cache, `${createHash("sha256").update([MODEL, WRITE, ANSWER, work].join("\0")).digest("hex").slice(0, 16)}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const written = await reply(WRITE, `<text>\n${work}\n</text>`, "questions");
  const own = await answers(work, written);
  const kept = written.filter((q, i) => own[i] !== null && plain(own[i]) === plain(q.a));
  if (!kept.length) throw new Error("no question about the work was answered right from the work itself");
  mkdirSync(cache, { recursive: true });
  writeFileSync(file, JSON.stringify(kept, null, 1));
  return kept;
}

/** The score of one message on those questions, with each question most rounds could not answer. */
export async function recall(message, questions) {
  const rounds = await Promise.all(Array.from({ length: ROUNDS }, () => answers(message, questions)));
  const asked = questions.map((q, i) => ({ ...q, answers: rounds.map((r) => r[i]) }));
  const answered = (q) => q.answers.filter((a) => a !== null).length / ROUNDS;
  return {
    value: asked.reduce((sum, q) => sum + answered(q), 0) / asked.length,
    evidence: asked.filter((q) => answered(q) < 0.5).map((q) => `${q.q} (${q.a})`),
    questions: asked,
  };
}
