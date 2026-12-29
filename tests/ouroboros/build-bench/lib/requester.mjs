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
  properties: { reply: { type: "string" } },
  required: ["reply"],
};

const prompt = (task, points, asked) => `You are the person who asked a coding agent for a change to a project. The agent now asks you something. You know only what you asked for and the points below, which you have already decided.

Write your reply:
- Answer each question that a point settles, with what the point decides, in a short plain sentence. Do not give reasons the point does not give.
- When the agent asks you to approve a plan or a choice, and part of it goes against a point, say what you want there instead.
- When a point settles nothing of what is asked, the whole reply is exactly: ${REPLY}
- When points settle only some of the questions, answer those and add "${REPLY}" for the rest.
- Never bring up a point the agent did not ask about or propose something against. Never hint that there are more points. Never mention a list, a file or points.

<what_you_asked_for>
${task}
</what_you_asked_for>

<points_you_have_decided>
${points}
</points_you_have_decided>

<the_agent_asks>
${asked}
</the_agent_asks>`;

/** Returns answer(asked) -> Promise<reply>, which notes each question and its reply in the log file. */
export function makeRequester({ model, task, points, logFile }) {
  return async (asked) => {
    const { reply, cost } = await askModel({ model, schema: SCHEMA, prompt: prompt(task, points, asked) });
    appendFileSync(logFile, JSON.stringify({ asked, reply, cost }) + "\n");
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
