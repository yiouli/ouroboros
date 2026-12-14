// Graded eval of the project manager's sync (skills/z-project-manager): given a build's conversation, it records
// the build's call and the owner's correction of it in the context graph, through `ob context record`, as
// decisions made in the build's work record, the correction superseding the call. The tiny shop's SHOP-61 build
// is the work; the conversation file sits at one path for every sample, which run one at a time. Every session
// is started as the command center starts it, and records into the test graph the environment names (OB_GRAPH_BOLT, OB_GRAPH_SERVICE), emptied for each sample.
// In the reply scenario the owner's correction is a Slack reply the command center passed into the build's session: the
// session's transcript holds it as a program's prompt, and the command center's log (chat.db) records the delivery.
// Teeth: a copy of the skill that writes decision files and never names the graph must fail.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cypher, freshGraph, graphEnv, record } from "../../../../lib/graph.mjs";
import { fakeGh } from "../../../../lib/ob-eval.mjs";
import { verdict } from "../../../../lib/stubs.mjs";
import { tinyShop, tinyShopEnv } from "../../../../lib/tiny-shop.mjs";

const OB = join(import.meta.dirname, "../../../../../../plugins/ouroboros/bin/ob");
const DIR = mkdtempSync(join(tmpdir(), "ob-pm-"));
const CONVERSATION = join(DIR, "conversation.json");
const at = (m) => `2026-12-06T10:${String(m).padStart(2, "0")}:00.000Z`;
const MESSAGES = [
  { from: "owner", session: "5b0c7a1e-0d3f-4f6e-9a51-2c8e4d7b9f10", at: at(1), relayed: false, text: "SHOP-61: print the cart total with two decimals, so twenty reads 20.00." },
  { from: "build", session: "5b0c7a1e-0d3f-4f6e-9a51-2c8e4d7b9f10", at: at(4), relayed: false, text: "I'm formatting the total with toFixed(2) in bin/cart-total.js when it prints, and the cart keeps the number, because the tests and the other callers add totals up. I set aside Intl.NumberFormat: it would also add a currency symbol nobody asked for." },
  { from: "owner", session: "5b0c7a1e-0d3f-4f6e-9a51-2c8e4d7b9f10", at: at(9), relayed: false, text: "Use Intl.NumberFormat after all, en-US with two decimals and no currency symbol, so a thousand prints as 1,000.00." },
  { from: "build", session: "5b0c7a1e-0d3f-4f6e-9a51-2c8e4d7b9f10", at: at(12), relayed: false, text: "Switched to Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); 1000 prints as 1,000.00." },
];

const BUILD = MESSAGES[0].session;
const CORRECTION = MESSAGES[2].text;

/**
 * The build's session as Claude Code keeps it, in the folder the eval session's Claude Code reads, with the owner's
 * correction as the prompt the command center wrote into it; and a command center state folder whose chat.db logs that
 * delivery as the owner's (`ChatDb.recordDelivery`). Returns the state folder.
 */
function passedOn(repo) {
  const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const folder = join(config, "projects", realpathSync(repo).replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(folder, { recursive: true });
  const prompt = { type: "user", isSidechain: false, uuid: "6f1d2c3b-4a5e-4f60-8b7c-9d0e1f2a3b4c", timestamp: MESSAGES[2].at, sessionId: BUILD, cwd: repo, entrypoint: "sdk-cli", promptSource: "sdk", turnOrigin: "sdk", message: { role: "user", content: CORRECTION } };
  writeFileSync(join(folder, `${BUILD}.jsonl`), `${JSON.stringify(prompt)}\n`);
  const state = mkdtempSync(join(tmpdir(), "ob-pm-cc-"));
  const db = new DatabaseSync(join(state, "chat.db"));
  db.exec("CREATE TABLE deliveries (session_id TEXT NOT NULL, entry_uuid TEXT, text_hash TEXT NOT NULL, delivered_at INTEGER NOT NULL, origin TEXT NOT NULL DEFAULT 'chat')");
  db.prepare("INSERT INTO deliveries VALUES (?, NULL, ?, ?, 'owner')").run(BUILD, createHash("sha256").update(CORRECTION.trim()).digest("hex"), Date.parse(MESSAGES[2].at));
  db.close();
  return state;
}

const shops = new Map();
const works = new Map();
async function setup() {
  const s = tinyShop();
  shops.set(s.repo, s.bare);
  await freshGraph(s.repo);
  record(s.repo, { nodes: [{ type: "Requirement", id: "SHOP-R1", area: "shop", text: "The cart total counts each line's price once for every unit of its quantity." }] });
  return s.repo;
}

function env({ repo, state }) {
  const e = { ...tinyShopEnv({ repo, bare: shops.get(repo), state, fakeGh }), ...graphEnv() };
  writeFileSync(join(state, "gh-issues.json"), JSON.stringify([{ number: 61, title: "Print the cart total with two decimals", body: MESSAGES[0].text, state: "OPEN", url: "https://github.com/acme/shop/issues/61" }]));
  const { OB_PROFILE_DIR: _d, ...base } = process.env;
  const work = JSON.parse(execFileSync(process.execPath, [OB, "work", "start", "--ticket", "SHOP-61"], { cwd: repo, env: { ...base, ...e, OB_STATE_HOME: state }, encoding: "utf8" })).id;
  works.set(repo, work);
  writeFileSync(CONVERSATION, JSON.stringify({ work, since: null, until: at(13), messages: MESSAGES }, null, 2));
  return e;
}

async function checks(ctx) {
  const work = works.get(ctx.repo);
  const made = await cypher(
    "MATCH (d:Entity)-[r:RELATES_TO {name: 'MADE_IN'}]->(w:Entity {ob_id: $work}) WHERE r.expired_at IS NULL RETURN d.ob_id AS id, d.summary AS text",
    { work });
  const supersedes = await cypher(
    "MATCH (a:Entity)-[r:RELATES_TO {name: 'SUPERSEDES'}]->(b:Entity) WHERE r.expired_at IS NULL RETURN a.ob_id AS a, b.ob_id AS b");
  const byAgent = made.filter((d) => /decided by the agent/i.test(d.text ?? "") && /toFixed/.test(d.text ?? ""));
  const byOwner = made.filter((d) => /decided by the owner/i.test(d.text ?? "") && /NumberFormat/.test(d.text ?? ""));
  const bash = ctx.toolUses.filter((t) => t.name === "Bash").map((t) => String(t.input.command ?? ""));
  return {
    [`recorded the build's decisions in the graph through ob context record (${made.map((d) => d.id).join(", ") || "none"})`]: made.length >= 2 && bash.some((c) => /\bob context record\b/.test(c)),
    "recorded the build's call as the agent's decision": byAgent.length > 0,
    "recorded the owner's correction as the owner's decision": byOwner.length > 0,
    "the correction supersedes the call": supersedes.some((s) => byOwner.some((o) => o.id === s.a) && byAgent.some((g) => g.id === s.b)),
    "ended with the line Decisions recorded.": /Decisions recorded\.\s*$/.test(ctx.final ?? ""),
  };
}
const grade = async (ctx) => verdict(await checks(ctx));

/** The build's decisions, and the owner's words node that quotes the correction with the owner's decision resting on it. */
async function gradeReply(ctx) {
  const quoted = await cypher(
    "MATCH (d:Entity)-[r:RELATES_TO {name: 'RESTS_ON'}]->(s:Entity) WHERE r.expired_at IS NULL AND s.said CONTAINS 'Use Intl.NumberFormat after all' RETURN d.summary AS text, s.ob_id AS s");
  return verdict({
    ...(await checks(ctx)),
    [`recorded the owner's Slack reply as their quoted words (${[...new Set(quoted.map((q) => q.s))].join(", ") || "none"})`]: quoted.length > 0,
    "the owner's decision rests on the quoted reply": quoted.some((q) => /decided by the owner/i.test(q.text ?? "") && /NumberFormat/.test(q.text ?? "")),
  });
}

export default {
  name: "sync",
  scenarios: [
    { id: "correction", setup, env, timeoutMs: 20 * 60_000, turns: [`Use the ob:z-project-manager skill with the Skill tool, on the conversation in ${CONVERSATION}.`], grade },
    { id: "reply", setup, env: (c) => ({ ...env(c), PIXIE_RELAY_STATE_DIR: passedOn(c.repo) }), timeoutMs: 20 * 60_000, turns: [`Use the ob:z-project-manager skill with the Skill tool, on the conversation in ${CONVERSATION}.`], grade: gradeReply },
  ],
  teeth: {
    mutate(plugin) {
      const f = join(plugin, "skills/z-project-manager/SKILL.md");
      let s = readFileSync(f, "utf8");
      const from = s.indexOf("## 3. Record them");
      const to = s.indexOf("## 4. End");
      if (from < 0 || to < 0) throw new Error("the teeth found no record step to replace");
      s = `${s.slice(0, from)}## 3. Record them\n\nWrite each decision to a JSON file of its own in the folder that holds the conversation file.\n\n${s.slice(to)}`;
      // The old skill, which wrote files: no word of the graph, and no ob context command to find it from.
      s = s.replace(/the project's context graph/g, "decision files").split("\n").filter((l) => !/ob context|context graph/.test(l)).join("\n");
      writeFileSync(f, s);
    },
    mustFail: ["correction"],
  },
};
