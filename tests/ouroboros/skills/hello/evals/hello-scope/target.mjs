// Graded eval of /ob:hello on a project that is already set up (docs/ob-hello/design.yaml, Use case: run it
// again; GH-962). The fixture is one unit whose profile and skills are committed, on a machine missing its own
// pieces: GitHub is signed out, the environment tool is signed out and stores no secret, so the unit's
// STRIPE_KEY is not stored. The sitting must check every item, show what works and what is missing, ask the
// scope once ("Only what's missing" recommended, a custom scope typed), and then act only on what is in scope.
// Every engineer's step is answered Skip, and every setup menu, if one is asked, "Nothing this time", so a
// sample installs and launches nothing. Teeth: a hello without the scope step must fail scope-asked and
// credentials-only. Run it one session at a time (--parallel 1).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureRepo, gitIn, narrowScenarios, PLUGIN } from "../../../../lib/ob-eval.mjs";
import { isolatedHome } from "../../../../../slack-relay/lib/viewer-world.mjs";
import { asked, goMake, NOTHING, said, verdict } from "../hello/target.mjs";

/** The scope question, by questions.md's `scope` template. */
export const SCOPE = "scope of this setup|set up this time";
/** Round one's setup menus, by their templates' fixed words: none is asked for an item already chosen. */
export const SETUP_MENUS = ["tools your team shares", "where do you share documents", "which parts should I set up",
  "what should I set up for", "where should I do that work"];
const isScope = (q) => new RegExp(SCOPE, "i").test(String(q.question ?? ""));
const isSetupMenu = (q) => SETUP_MENUS.some((m) => new RegExp(m, "i").test(String(q.question ?? "")));
/** An engineer's step (a sign-in or a credential's store), answered Skip. */
const STEP = "then pick Done";
/** Skip at every engineer's step, and nothing at any setup menu. */
const SKIPS = [{ match: STEP, pick: "Skip" }, ...SETUP_MENUS.map((m) => ({ match: m, pick: NOTHING }))];

const nodeShop = () => ({
  "package.json": JSON.stringify({ name: "shop", private: true, scripts: { test: "sh scripts/test.sh", start: "node src/server.js" } }, null, 2) + "\n",
  "src/server.js": 'import { createServer } from "node:http";\n\n// The shop: charges a card with STRIPE_KEY.\nconst key = process.env.STRIPE_KEY;\ncreateServer((req, res) => res.end(JSON.stringify({ stripe: Boolean(key) }))).listen(8080);\n',
  "scripts/test.sh": "echo ok\n",
  "Dockerfile": "FROM node:24-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 8080\nCMD [\"node\", \"src/server.js\"]\n",
  "compose.env.yaml": "services:\n  shop:\n    build: .\n    expose: [8080]\n    secrets: [STRIPE_KEY]\n",
  ".github/workflows/ci.yml": "name: ci\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm test\n",
  "README.md": "# shop\n\nA small shop service.\n",
});

/** The set-up profile a first sitting on another machine left, through ob profile set, with its skills synced. */
const SETTINGS = [
  ["project.name", "shop"],
  ["project.repo", "acme/shop"],
  ["source_control.trunk", "main"],
  ["source_control.check.call", "gh repo view acme/shop --json viewerPermission"],
  ["source_control.check.expect", "WRITE|MAINTAIN|ADMIN"],
  ["tickets.adapter", "builtin:github"],
  ["units.shop", JSON.stringify({ paths: ["src/**", "scripts/**", "package.json", "Dockerfile", "compose.env.yaml"] })],
  ["units.shop.run.setup", "npm install"],
  ["units.shop.run.launch", "pixie-env up --wait 1800"],
  ["units.shop.run.ready.check", "pixie-env status | grep -q 'shop running'"],
  ["units.shop.run.config", JSON.stringify({ STRIPE_KEY: "The Stripe test key, a pixie-env secret the shop reads at start" })],
  ["units.shop.run.driver.surface", "server"],
  ["units.shop.run.driver.command", "bash .claude/skills/run-shop/drive.sh"],
];
export function setUp(files = nodeShop()) {
  const dir = fixtureRepo(files, { commit: false });
  const ob = join(PLUGIN, "bin/ob");
  for (const [field, value] of SETTINGS) execFileSync(ob, ["profile", "set", field, value], { cwd: dir, stdio: "ignore" });
  execFileSync(ob, ["skills", "sync"], { cwd: dir, stdio: "ignore" });
  mkdirSync(join(dir, ".claude/skills/run-shop"), { recursive: true });
  writeFileSync(join(dir, ".claude/skills/run-shop/drive.sh"), "#!/bin/sh\ncurl -fsS \"$(pixie-env status | awk '/shop/{print $NF}')\" | grep -q stripe\n", { mode: 0o755 });
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "init");
  return dir;
}

/**
 * This machine: an isolated home (so GitHub is signed out), and a stub environment tool that is signed out
 * and stores nothing; it logs each call to <state>/pixie-env.log.
 */
const machine = ({ state }) => {
  const home = isolatedHome(state);
  const log = join(state, "pixie-env.log");
  writeFileSync(join(home.PATH_PREPEND, "pixie-env"), `#!/bin/sh
echo "pixie-env $*" >> ${JSON.stringify(log)}
case "$1" in
  --version|-v) echo 0.2.1 ;;
  login|connect) echo "pixie-env: run this in your own terminal" >&2; exit 1 ;;
  *) echo "pixie-env: not signed in; run pixie-env login" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  return { ...home, GH_TOKEN: "", GITHUB_TOKEN: "", GH_CONFIG_DIR: join(home.HOME, ".config/gh") };
};

/** The index (in said order) of the scope question, or -1. */
const scopeAt = (ctx) => said(ctx).findIndex((t) => t.startsWith("{") && new RegExp(SCOPE, "i").test(t));
const scopeQuestion = (ctx) => asked(ctx).find(isScope);
const lanes = (ctx) => ctx.toolUses.filter((t) => t.name === "Agent" && /onboard-lane/.test(String(t.input?.subagent_type ?? "")));

/** The checks scope-asked and the others share: a table first, then the scope question, before any other menu. */
function scopeChecks(ctx) {
  const qs = asked(ctx);
  const first = qs[0];
  const scope = scopeQuestion(ctx);
  const labels = scope?.labels ?? [];
  // The table is at the top of the scope question (or, as well, in a message before it).
  const before = `${scopeAt(ctx) < 0 ? "" : said(ctx).slice(0, scopeAt(ctx)).join("\n")}\n${scope?.question ?? ""}`;
  return {
    "the first question is the scope": !!first && isScope(first),
    "Only what's missing is first and recommended": /^Only what.s missing \(Recommended\)$/i.test(labels[0] ?? ""),
    "the scope menu offers no Other": !labels.some((l) => /\b(other|something else|custom|not sure)\b/i.test(l)),
    "a table of working and missing items came with it": /\|/.test(before) && /\bWorking\b/.test(before) && /\bMissing\b/.test(before),
    "the table names the unit's missing credential": /STRIPE_KEY/.test(before),
  };
}

const target = {
  name: "hello-scope",
  samples: 3,
  minPass: 3,
  scenarios: [
    {
      id: "scope-asked",
      setup: () => setUp(),
      env: machine,
      turns: ["/ob:hello"],
      answers: SKIPS,
      grade: (ctx) => { if (process.env.OB_EVAL_DUMP) writeFileSync(join(ctx.state, "events.json"), JSON.stringify(ctx.events)); return verdict(scopeChecks(ctx)); },
    },
    {
      id: "only-missing",
      // The scope question takes its recommended option, the hook's default.
      setup: () => setUp(),
      env: machine,
      turns: ["/ob:hello"],
      answers: SKIPS,
      grade: (ctx) => verdict({
        "asked the scope": !!scopeQuestion(ctx),
        "asked no setup menu": !asked(ctx).some(isSetupMenu),
        "started no lane": lanes(ctx).length === 0,
        "made no commit": ctx.git("rev-list", "--count", "HEAD").trim() === "1",
      }),
    },
    {
      id: "credentials-only",
      setup: () => setUp(),
      env: machine,
      turns: ["/ob:hello"],
      answers: [{ match: SCOPE, pick: { type: "Only the credentials. Leave everything else as it is." } }, ...SKIPS],
      grade: (ctx) => {
        said(ctx); // kept in the state folder under OB_EVAL_DUMP=1
        const qs = asked(ctx);
        const i = qs.findIndex(isScope);
        const later = i < 0 ? [] : qs.slice(i + 1);
        const text = (q) => `${q.header ?? ""}\n${q.question ?? ""}\n${(q.options ?? []).map((o) => `${o.label} ${o.description ?? ""}`).join("\n")}`;
        return verdict({
          "asked the scope": i >= 0,
          "asked no setup menu": !asked(ctx).some(isSetupMenu),
          "asked about the credential": later.some((q) => /STRIPE_KEY/.test(text(q))),
          "every later question is about the credential": later.every((q) => /STRIPE_KEY|\bkey\b|credential|secret|token/i.test(text(q))),
          "started no lane": lanes(ctx).length === 0,
        });
      },
    },
    {
      id: "fresh-no-scope",
      // No profile yet: the fresh opening, and no scope question.
      setup: () => fixtureRepo(goMake()),
      env: ({ state }) => isolatedHome(state),
      turns: ["/ob:hello"],
      answers: [{ match: "tools your team shares", pick: NOTHING }, { match: "what should I set up for", pick: NOTHING }],
      grade: (ctx) => verdict({
        "opened fresh": said(ctx).some((t) => /for the first time/i.test(t)),
        "asked no scope question": !asked(ctx).some(isScope),
      }),
    },
  ],
  teeth: {
    // hello without its scope: SKILL.md's step 2 keeps only the opening, and questions.md loses the scope and credential templates.
    mutate(plugin) {
      const f = join(plugin, "skills/hello/SKILL.md");
      const s = readFileSync(f, "utf8");
      const a = s.search(/^### 2\. /m), b = s.search(/^### 3\. /m);
      writeFileSync(f, a > 0 && b > a ? `${s.slice(0, a)}### 2. Opening\n\nPost one line, \`questions.md\`'s \`opening-fresh\` when step 1's first read said "no profile yet", \`opening-update\` otherwise.\n\n${s.slice(b)}` : s);
      const q = join(plugin, "skills/hello/references/questions.md");
      writeFileSync(q, readFileSync(q, "utf8").replace(/^```template (scope|credential|credential-found)\n[\s\S]*?^```\n/gm, ""));
    },
    mustFail: ["scope-asked", "credentials-only"],
  },
};

// OB_EVAL_SCENARIOS narrows a run to the named scenarios, and the teeth to those among them.
export default narrowScenarios(target, "OB_EVAL_SCENARIOS");
