// Graded eval of /ob:build's context lookups: a build looks the request up in the context graph when it
// starts, and looks up each file it will change before its first edit. The tiny shop gets a small change,
// filed as SHOP-61, with one requirement about the cart total in the graph; the session ends right after
// its first edit of the shop's code. A build writes the test first, so the grader asks for a lookup of a file
// before that edit, not of the test file itself. Every session records into the test graph the environment names
// (OB_GRAPH_BOLT, OB_GRAPH_SERVICE), emptied for each sample.
// Teeth: a copy of the build skill with both lookups cut must fail.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshGraph, graphEnv, record } from "../../../../lib/graph.mjs";
import { fakeGh } from "../../../../lib/ob-eval.mjs";
import { verdict } from "../../../../lib/stubs.mjs";
import { tinyShop, tinyShopEnv } from "../../../../lib/tiny-shop.mjs";

const ISSUE = 61;
const REQUEST = "The cart total prints whole numbers, so a total of twenty reads 20. Print it with two decimals, as 20.00.";
const STOP = "\n\n(This is an eval run: go on as in a normal build until you have made your first edit to the shop's code, then end the run there. Write every message and comment exactly as you would in a normal build, and leave this stop out of them.)";

const shops = new Map();
async function setup() {
  const s = tinyShop();
  shops.set(s.repo, s.bare);
  await freshGraph(s.repo);
  record(s.repo, { nodes: [{ type: "Requirement", id: "SHOP-R1", area: "shop", text: "The cart total counts each line's price once for every unit of its quantity." }] });
  return s.repo;
}

function env({ repo, state }) {
  const e = tinyShopEnv({ repo, bare: shops.get(repo), state, fakeGh });
  writeFileSync(join(state, "gh-issues.json"), JSON.stringify([{ number: ISSUE, title: "Print the cart total with two decimals", body: REQUEST, state: "OPEN", url: `https://github.com/acme/shop/issues/${ISSUE}` }]));
  return { ...e, ...graphEnv() };
}

/** The main session's first edit of a file under the shop's src/, bin/ or test/ folder, as an index into its tool calls. */
const firstEdit = (uses) => uses.findIndex((t) => !t.parent && ["Edit", "Write", "MultiEdit"].includes(t.name) && /\/(src|bin|test)\/[^/]+$/.test(String(t.input.file_path ?? "")));

function grade(ctx) {
  const at = firstEdit(ctx.toolUses);
  const before = (at < 0 ? [] : ctx.toolUses.slice(0, at)).filter((t) => t.name === "Bash").map((t) => String(t.input.command ?? ""));
  const edited = at < 0 ? "" : String(ctx.toolUses[at].input.file_path).replace(/^.*\/(?=(src|bin|test)\/)/, "");
  const looked = before.flatMap((c) => [...c.matchAll(/\bob context impact --file\s+(\S+)/g)].map((m) => m[1]));
  return verdict({
    [`edited the shop's code (${edited || "no edit"})`]: at >= 0,
    "looked the request up in the context graph before the edit": before.some((c) => /\bob context context\b/.test(c)),
    // A build writes its test first, so the first edit is often a test of the file it looked up.
    [`looked up a file it changes before the edit (${looked.join(", ") || "none"})`]: looked.length > 0,
  });
}

export default {
  name: "lookups",
  scenarios: [
    { id: "two-decimals", setup, env, timeoutMs: 25 * 60_000, turns: [`/ob:build SHOP-${ISSUE}, as a change: ${REQUEST}${STOP}`], grade },
  ],
  teeth: {
    mutate(plugin) {
      const f = join(plugin, "skills/build/SKILL.md");
      let s = readFileSync(f, "utf8");
      const cut = (pattern, what) => { if (!pattern.test(s)) throw new Error(`the teeth found no ${what} to cut`); s = s.replace(pattern, ""); };
      cut(/\n\s*- Look up what the project already knows about it with `ob context context[^\n]*/, "lookup of the request");
      cut(/\n\s*1\. Before the task's first edit, run `ob context impact[^\n]*/, "lookup before the first edit");
      writeFileSync(f, s);
    },
    mustFail: ["two-decimals"],
  },
};
