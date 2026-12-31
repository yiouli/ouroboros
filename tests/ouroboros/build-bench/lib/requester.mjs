// The person who asked for a vague case's change. Their verify/<case id>/answers.md holds the points the project really
// decided. When the session asks something, a small model answers from those points only what was asked, and says "your
// recommendation" to everything they don't settle. The session never sees the file: menus come here from
// sandbox/answer.mjs over a local port, and questions in plain text from the runner.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { askModel } from "./ask-model.mjs";
import { REPLY } from "./session.mjs";

const SCHEMA = {
  type: "object",
  properties: { parts: { type: "array", minItems: 1, items: { type: "object",
    properties: { about: { type: "string" }, point: { type: "integer" }, reply: { type: "string" } }, required: ["about", "point", "reply"] } } },
  required: ["parts"],
};

const REPORT = { type: "object", properties: { built: { type: "boolean" }, questions: { type: "array", items: { type: "string" } } }, required: ["built", "questions"] };

const reportPrompt = (asked) => `A coding agent wrote the message below to the person who asked it for a change. Say:
- built: whether it reports the change as already made, rather than describing what it wants to make.
- questions: each question it asks that person, in its own words, with what is needed to understand it and nothing else about what it made.

<message>
${asked}
</message>`;

const prompt = (task, points, asked) => `You are the person who asked a coding agent for a change to a project. The agent now asks you something. You know only what you asked for and the numbered points below, which you have already decided.

Split what the agent asks into parts: one for each question, and, when it asks you to approve a plan or a choice, one for each piece of it that goes against a point. A plan that goes against no point is one part. For each part give:
- about: what it asks, in two to six words, such as "where the tests go".
- point: the number of the one point that settles it best, or 0 when none does. A point settles it only when its own words give the answer. One that is only related does not: a point that says how large something is doesn't say whether people may change it.
- reply: what that one point decides about it, in one or two short plain sentences, in your own voice. Use nothing from any other point, since the agent has to ask about those itself. Give the decision, never advice on how to build it. Against a piece of a plan, say you don't want it and what the point says you want in its place. Empty when point is 0.

Leave out what the agent neither asks nor proposes. Never mention points, numbers or a list.

<what_you_asked_for>
${task}
</what_you_asked_for>

<points_you_have_decided>
${points}
</points_you_have_decided>

<the_agent_asks>
${asked}
</the_agent_asks>`;

/** The reply to all parts: the settled ones answered, the others left to the agent. */
export function replyOf(parts) {
  const settled = parts.filter((p) => p.point), open = parts.filter((p) => !p.point);
  if (!settled.length) return REPLY;
  return [...settled.map((p) => p.reply), ...open.map((p) => `On ${p.about}: ${REPLY}.`)].join(" ");
}

/** Returns answer(asked) -> Promise<reply>, which notes each question and its reply in the log file. */
export function makeRequester({ model, task, points, logFile }) {
  const numbered = points.trim().split(/^- /m).filter(Boolean).map((p, i) => `${i + 1}. ${p.trim()}`).join("\n");
  return async (asked) => {
    // A report of finished work is not a plan to approve: only its questions are answered, or the reply would point out
    // everything in it that goes against a point, which the agent never asked about.
    const report = await askModel({ model, schema: REPORT, prompt: reportPrompt(asked) });
    const about = report.built && report.questions.length ? report.questions.join("\n") : asked;
    const { parts, cost } = await askModel({ model, schema: SCHEMA, prompt: prompt(task, numbered, about) });
    const reply = replyOf(parts);
    appendFileSync(logFile, JSON.stringify({ asked, reply, cost: cost + report.cost }) + "\n");
    return reply;
  };
}

/** One menu question as text, its options included. */
const asText = (q) => [q.question, ...(q.options ?? []).map((o) => `- ${o.label}${o.description ? `: ${o.description}` : ""}`)].join("\n");

/** Answers the menu hook's questions on a local port, and resolves with the port. */
export function serveRequester(answer) {
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const d of req) body += d;
      const questions = JSON.parse(body);
      const replies = await Promise.all(questions.map((q) => answer(asText(q))));
      res.end(JSON.stringify(Object.fromEntries(questions.map((q, i) => [q.question, replies[i]]))));
    } catch (e) { res.statusCode = 500; res.end(e.message); }
  });
  server.unref();
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}
