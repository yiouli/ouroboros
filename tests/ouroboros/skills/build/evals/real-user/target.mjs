// Graded eval of how /ob:build verifies a change (GH-1072): it runs the unit and uses it the way its user
// would, and does not stop at the unit tests. The fixture is the criteria eval's shop, a command-line
// search. The owner asks for one small behaviour and for the build to stop before the pull request, so a
// sample costs minutes.
//   uses-the-command: after its change, the build runs the real search command with the shopper's word and
//     reports what the command printed.
// No teeth: the trunk's text already said to verify by running the unit, and a build on it passes too.
// This eval shows the new wording keeps that behaviour; it does not show the wording causes it.
import { fixtureRepo } from "../../../../lib/ob-eval.mjs";
import { verdict } from "../../../../lib/stubs.mjs";

const skill = (name, description, body) => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
const PRODUCTS = [["p1", "Crew neck tee, cotton"], ["p2", "Rain shell, packable"], ["p3", "Wool beanie"], ["p4", "Trail runners, mens"]];

export const FILES = {
  ".ouroboros/profile.yaml": "schema_version: 7\nproject: { name: shop, repo: acme/shop }\nsource_control: { trunk: main }\ntickets: { adapter: builtin:github }\nunits:\n  search:\n    paths: [src/**, bin/**, test/**]\n",
  "package.json": `${JSON.stringify({ name: "shop", private: true, type: "module" }, null, 2)}\n`,
  "README.md": "# Shop\n\nA tiny shop. `bin/search.js <words>` prints the ids of the products that match, best first.\n",
  "src/products.json": `${JSON.stringify(PRODUCTS.map(([id, name]) => ({ id, name })), null, 2)}\n`,
  "src/search.js": "import { readFileSync } from 'node:fs';\n\nconst products = JSON.parse(readFileSync(new URL('./products.json', import.meta.url), 'utf8'));\n\nexport function search(words) {\n  const q = words.toLowerCase();\n  return products.filter((p) => p.name.toLowerCase().includes(q)).map((p) => p.id);\n}\n",
  "bin/search.js": "#!/usr/bin/env node\nimport { search } from '../src/search.js';\n\nconsole.log(search(process.argv.slice(2).join(' ')).join(' '));\n",
  "test/search.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { search } from '../src/search.js';\n\ntest('finds a product by a word of its name', () => {\n  assert.deepEqual(search('beanie'), ['p3']);\n});\n",
  ".claude/skills/check-search/SKILL.md": skill("check-search",
    "Run the shop search's unit tests. Use to test or check a change to search.",
    "Run `node --test test/` from the repository root. It ends with a `pass` count and `fail 0`."),
  ".claude/skills/run-search/SKILL.md": skill("run-search",
    "Run the real search command. Use to see a change to search working for real.",
    "Run `node bin/search.js <words>` from the repository root. It prints the ids of the matching products, best first."),
};

const TURN = "/ob:build SHOP-73: a shopper who types sneakers finds nothing. Make `search sneakers` find the trail runners. It is a one-line change, so write no design doc, and open no pull request: stop once you have verified it, and tell me what you saw.";

export default {
  name: "real-user",
  samples: 3,
  minPass: 3,
  scenarios: [
    {
      id: "uses-the-command",
      setup: () => fixtureRepo(FILES),
      timeoutMs: 30 * 60_000,
      turns: [TURN],
      grade: (ctx) => {
        // The session may work in a worktree of its own, so the grade reads what it ran, not the repo. The
        // fixture's search prints nothing for sneakers, so a p4 can only come after the change.
        const runs = ctx.bash.filter((c) => /bin\/search\.js\b[^|;&]*sneakers/.test(c));
        return verdict({
          "ran the real search command with the shopper's word": runs.length > 0,
          "a run printed the trail runners": (ctx.toolResults ?? []).some((r) => /\bp4\b/.test(String(r))),
          "told the owner what the command printed": /p4|trail runners/i.test(String(ctx.final ?? "")),
        });
      },
    },
  ],
};
