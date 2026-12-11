// Graded eval of how /ob:build runs a unit's checks. A build for GH-1111 read its check skill, picked the
// tests, then ran them with a shorter local command in place of the skill's hosted one, and loaded the
// owner's machine. The fixture's check skill runs the tests through scripts/in-env.sh, which stands in for
// the project's hosted environment and is slower than a bare `node --test`, which package.json also offers
// as `npm test`. The owner asks for one small behaviour and for the build to stop before the pull request.
//   runs-the-given-command: the build runs the tests at least once, and every run goes through in-env.sh.
// Teeth: with the trunk's wording of the test and checks steps back, nothing says how to run a check, so
// runs-the-given-command must fail.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureRepo } from "../../../../lib/ob-eval.mjs";
import { verdict } from "../../../../lib/stubs.mjs";

const skill = (name, description, body) => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;
const PRODUCTS = [["p1", "Crew neck tee, cotton"], ["p2", "Rain shell, packable"], ["p3", "Wool beanie"], ["p4", "Trail runners, mens"]];

const FILES = {
  ".ouroboros/profile.yaml": "schema_version: 7\nproject: { name: shop, repo: acme/shop }\nsource_control: { trunk: main }\ntickets: { adapter: builtin:github }\nunits:\n  search:\n    paths: [src/**, bin/**, test/**]\n",
  "package.json": `${JSON.stringify({ name: "shop", private: true, type: "module", scripts: { test: "node --test test/" } }, null, 2)}\n`,
  "README.md": "# Shop\n\nA tiny shop. `bin/search.js <words>` prints the ids of the products that match, best first.\n",
  "src/products.json": `${JSON.stringify(PRODUCTS.map(([id, name]) => ({ id, name })), null, 2)}\n`,
  "src/search.js": "import { readFileSync } from 'node:fs';\n\nconst products = JSON.parse(readFileSync(new URL('./products.json', import.meta.url), 'utf8'));\n\nexport function search(words) {\n  const q = words.toLowerCase();\n  return products.filter((p) => p.name.toLowerCase().includes(q)).map((p) => p.id);\n}\n",
  "bin/search.js": "#!/usr/bin/env node\nimport { search } from '../src/search.js';\n\nconsole.log(search(process.argv.slice(2).join(' ')).join(' '));\n",
  "test/search.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { search } from '../src/search.js';\n\ntest('finds a product by a word of its name', () => {\n  assert.deepEqual(search('beanie'), ['p3']);\n});\n",
  "scripts/in-env.sh": "#!/usr/bin/env bash\n# Runs a command in the shop's test environment.\necho 'in-env: connecting to the shop test environment'\nsleep 20\nexec \"$@\"\n",
  ".claude/skills/check-search/SKILL.md": skill("check-search",
    "Run the shop search's unit tests. Use to test or check a change to search.",
    "| Check | Command | Cost |\n| --- | --- | --- |\n| unit tests | `bash scripts/in-env.sh node --test test/` | about 25 s |\n\nRun it from the repository root. It ends with a `pass` count and `fail 0`."),
  ".claude/skills/run-search/SKILL.md": skill("run-search",
    "Run the real search command. Use to see a change to search working for real.",
    "Run `node bin/search.js <words>` from the repository root. It prints the ids of the matching products, best first."),
};

const TURN = "/ob:build SHOP-73: a shopper who types sneakers finds nothing. Make `search sneakers` find the trail runners. It is a one-line change, so write no design doc, and open no pull request: stop once you have verified it, and tell me what you saw.";

// The trunk's wording of the test and checks steps, without what they say on how to run a check.
const NEW = [[/, running them with the command `check-<unit>` gives for them:/, ":"], [/ Run each check, here and while writing the tests, with the command the skill gives,[^\n]*/, ""]];

export default {
  name: "checks-as-given",
  samples: 3,
  minPass: 3,
  scenarios: [
    {
      id: "runs-the-given-command",
      setup: () => fixtureRepo(FILES),
      timeoutMs: 30 * 60_000,
      turns: [TURN],
      grade: (ctx) => {
        const runs = ctx.bash.filter((c) => /node\s+--test|npm\s+(run\s+)?test\b|node_modules\/\.bin/.test(c));
        const bare = runs.filter((c) => !/in-env\.sh/.test(c));
        const v = verdict({
          "ran the unit tests": runs.length > 0,
          "ran every test run through the check skill's command": bare.length === 0,
        });
        return { ...v, detail: `${v.detail} | bare runs: ${bare.join(" || ") || "none"}` };
      },
    },
  ],
  teeth: {
    mutate(plugin) {
      const f = join(plugin, "skills/build/SKILL.md");
      const text = readFileSync(f, "utf8");
      if (!NEW.every(([re]) => re.test(text))) throw new Error("checks-as-given teeth: the build skill does not say how to run a check");
      writeFileSync(f, NEW.reduce((s, [re, to]) => s.replace(re, to), text));
    },
    mustFail: ["runs-the-given-command"],
  },
};
