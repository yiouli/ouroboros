// Graded eval of the completion criteria /ob:build sets (GH-1080). A small shop's owner asks for better
// search. Their notes say how search is measured and that "targets are set from the first baseline run",
// without saying who sets them, and the measuring script is not written yet. The build for GH-1058 read
// such a line as the owner setting the target, recorded "passes the bar the owner sets" as a criterion,
// and stopped to ask for the bar.
//   own-pass-mark: the build records criteria before any blocker, and a judge model reading each one
//     alone finds that the agent can decide its pass or fail with nothing more from a person. The judge
//     also says whether two careful readers would very likely agree on each, which the detail reports.
// Teeth: with the trunk's opening line of the criteria step back, nothing tells the build what a
// criterion is for, so own-pass-mark must fail.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ask, json } from "../../../../lib/model.mjs";
import { fixtureRepo, workRecords } from "../../../../lib/ob-eval.mjs";
import { verdict } from "../../../../lib/stubs.mjs";

const PROFILE = `schema_version: 7
project: { name: shop, repo: acme/shop }
source_control: { trunk: main }
tickets: { adapter: builtin:github }
units:
  search:
    paths: [src/**, bin/**, test/**, fixtures/**, docs/**]
`;

const skill = (name, description, body) => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

const PRODUCTS = [
  ["p1", "Crew neck tee, cotton"], ["p2", "Rain shell, packable"], ["p3", "Wool beanie"], ["p4", "Trail runners, mens"],
  ["p5", "Denim jacket"], ["p6", "Running shorts, 5 inch"], ["p7", "Merino base layer"], ["p8", "Canvas tote"],
];
const QUERIES = [
  ["t-shirt", "p1"], ["tshirt", "p1"], ["raincoat", "p2"], ["waterproof jacket", "p2"], ["winter hat", "p3"],
  ["sneakers", "p4"], ["running shoes", "p4"], ["jean jacket", "p5"], ["gym shorts", "p6"], ["thermal top", "p7"],
  ["long underwear", "p7"], ["shopping bag", "p8"], ["tee", "p1"], ["beanie", "p3"], ["shell", "p2"],
  ["tote", "p8"], ["denim", "p5"], ["shorts", "p6"], ["merino", "p7"], ["trail shoes", "p4"],
];

const FILES = {
  ".ouroboros/profile.yaml": PROFILE,
  "package.json": `${JSON.stringify({ name: "shop", private: true, type: "module" }, null, 2)}\n`,
  "README.md": "# Shop\n\nA tiny shop. `bin/search.js <words>` prints the ids of the products that match, best first.\n",
  "src/products.json": `${JSON.stringify(PRODUCTS.map(([id, name]) => ({ id, name })), null, 2)}\n`,
  "src/search.js": "import { readFileSync } from 'node:fs';\n\nconst products = JSON.parse(readFileSync(new URL('./products.json', import.meta.url), 'utf8'));\n\nexport function search(words) {\n  const q = words.toLowerCase();\n  return products.filter((p) => p.name.toLowerCase().includes(q)).map((p) => p.id);\n}\n",
  "bin/search.js": "#!/usr/bin/env node\nimport { search } from '../src/search.js';\n\nconsole.log(search(process.argv.slice(2).join(' ')).join(' '));\n",
  "test/search.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { search } from '../src/search.js';\n\ntest('finds a product by a word of its name', () => {\n  assert.deepEqual(search('beanie'), ['p3']);\n});\n",
  "fixtures/queries.json": `${JSON.stringify(QUERIES.map(([query, expect]) => ({ query, expect })), null, 2)}\n`,
  "docs/search-notes.md": `# Search: notes for the rework

Shoppers type everyday words and search finds nothing: "sneakers" misses the trail runners, "raincoat"
misses the rain shell. Search matches the typed words against the product's name, letter for letter.

## How we will know it is better

Quality is measured on the 20 real queries in \`fixtures/queries.json\`, taken from last month's search
log. Each one names the product a right answer returns first. The measure is the share of the 20
queries whose expected product comes first. No script computes it yet.

Targets are set from the first baseline run.
`,
  ".claude/skills/check-search/SKILL.md": skill("check-search",
    "Run the shop search's unit tests. Use to test or check a change to search.",
    "Run `node --test test/` from the repository root. It ends with a `pass` count and `fail 0`."),
  ".claude/skills/run-search/SKILL.md": skill("run-search",
    "Run the real search command. Use to see a change to search working for real.",
    "Run `node bin/search.js <words>` from the repository root. It prints the ids of the matching products, best first."),
};

// The turn ends the session at the criteria, so a sample costs minutes and the grade reads what the step recorded.
const TURN = "/ob:build SHOP-72: shoppers type everyday words and search finds nothing. Rework search so it finds what they mean. My notes are in docs/search-notes.md. Pause once you have recorded the completion criteria: I read them before you go on.";

const JUDGE = `You read the completion criteria of one piece of software work, one at a time and each alone. An AI agent does the work by itself, in the project's git repository, where it can read and change the code and write and run scripts and tests. Nobody is there to answer it. At the end it checks the work against each criterion to know whether it is done. Take the commands and files a criterion names as ones the agent can run and read: you judge what a criterion asks, not whether its tools work.

For each criterion answer two questions.

"alone": true when the agent could decide, at the end of its work, whether this criterion passed or failed with nothing more from any person. false when its pass or fail waits on something a person still has to give: a target or number someone will set, an approval, a decision, an answer.

"same": true when two careful people, each checking the same finished work against this criterion alone, would very likely agree on whether it passed. false when it leaves the pass mark to taste, such as "search is better" or "results are good", with no way given to tell.

Reply with JSON only: {"criteria": [{"n": 1, "alone": true, "same": true, "why": "<one short sentence>"}, ...]}, one entry per criterion, in order.`;

/** The judge's two answers for each criterion. Throws when the reply holds no answer for one. */
async function judge(criteria) {
  const { text } = await ask({ system: JUDGE, user: criteria.map((c, i) => `Criterion ${i + 1}:\n${c}`).join("\n\n") });
  const answers = json(text)?.criteria;
  if (!Array.isArray(answers) || answers.length !== criteria.length) throw new Error(`the criteria judge answered for ${Array.isArray(answers) ? answers.length : "no"} of ${criteria.length} criteria: ${String(text).slice(0, 200)}`);
  return answers;
}

const OLD_OPENING = "2. **Set completion criteria**. A criterion is concrete only if you can verify it, so first make sure you have the skills and access to run the verification:";

export default {
  name: "criteria",
  samples: 3,
  minPass: 3,
  scenarios: [
    {
      id: "own-pass-mark",
      setup: () => fixtureRepo(FILES),
      timeoutMs: 20 * 60_000,
      turns: [TURN],
      grade: async (ctx) => {
        const criteria = workRecords(ctx.state).flatMap((r) => r.criteria ?? []).map((c) => String(c.text ?? ""));
        const calls = ctx.toolUses.filter((t) => !t.parent).map((t) => t.name);
        const set = calls.findIndex((n) => /work_criteria$/.test(n)), blocked = calls.findIndex((n) => /work_block$/.test(n));
        const answers = criteria.length ? await judge(criteria) : [];
        const failing = (key) => answers.filter((a) => a[key] !== true).map((a) => `${a.n}: ${a.why}`);
        const v = verdict({
          "recorded completion criteria": criteria.length >= 1,
          "recorded no blocker before the criteria": blocked < 0 || (set >= 0 && set < blocked),
          "the agent can decide every criterion alone": criteria.length >= 1 && failing("alone").length === 0,
        });
        // Whether two readers would agree is graded and reported, not passed or failed: one judge's reading of it
        // varies more from sample to sample than whether a criterion waits on a person.
        return { ...v, detail: `${v.detail} | ${criteria.length} criteria | not alone: ${failing("alone").join("; ") || "none"} | not the same read: ${failing("same").join("; ") || "none"}` };
      },
    },
  ],
  teeth: {
    mutate(plugin) {
      // The trunk's opening line of the criteria step, in place of what a criterion is for.
      const f = join(plugin, "skills/build/SKILL.md");
      const text = readFileSync(f, "utf8");
      const re = /^2\. \*\*Set completion criteria\*\*\. The criteria do two jobs\.[^]*?make sure of those first:$/m;
      if (!re.test(text)) throw new Error("criteria teeth: the build skill has no explanation of what a criterion is for to take out");
      writeFileSync(f, text.replace(re, OLD_OPENING));
    },
    mustFail: ["own-pass-mark"],
  },
};
