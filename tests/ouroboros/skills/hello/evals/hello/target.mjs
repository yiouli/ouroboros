// Graded eval of /ob:hello's facts (docs/ob-hello/design.yaml, Evals): the project facts the main session
// records during homework, on one-part fixture repos in Go and Rails. Round one's menus are answered
// "Nothing this time", so no lane starts and the sitting goes from round one to the survey, round two, the
// machine check and the close. The check commands are the lanes', graded in hello-lanes.
// Teeth: a hello cut at its Homework step, which never surveys, asks round two or closes, must fail
// go-make and contradicted.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureRepo, gitIn, narrowScenarios, parseYaml as parse, PLUGIN } from "../../../../lib/ob-eval.mjs";
import { isolatedHome } from "../../../../../slack-relay/lib/viewer-world.mjs";
import { refusedIds } from "../question-grader.mjs";

const NEVER_GUESSED = new Set(
  execFileSync(join(PLUGIN, "bin/ob"), ["profile", "schema"]).toString().split("\n")
    .filter((l) => /never guessed/.test(l)).map((l) => l.split(/\s+/)[0]),
);

export const goMake = (branch = "main") => ({
  "go.mod": "module github.com/acme/feeds\n\ngo 1.23\n",
  "main.go": 'package main\n\nimport (\n\t"net/http"\n\n\t"github.com/acme/feeds/internal/api"\n)\n\nfunc main() { http.ListenAndServe(":8080", api.Router()) }\n',
  "internal/api/router.go": 'package api\n\nimport "net/http"\n\n// Router serves the JSON API.\nfunc Router() *http.ServeMux {\n\tm := http.NewServeMux()\n\tm.HandleFunc("GET /v1/feeds", listFeeds)\n\tm.HandleFunc("POST /v1/feeds", createFeed)\n\treturn m\n}\n\nfunc listFeeds(w http.ResponseWriter, r *http.Request)  {}\nfunc createFeed(w http.ResponseWriter, r *http.Request) {}\n',
  "Makefile": ".PHONY: lint test\n\nlint:\n\tgo vet ./...\n\tgolangci-lint run\n\ntest:\n\tgo test -race ./...\n",
  ".github/workflows/ci.yml": `name: ci\non:\n  push:\n    branches: [${branch}]\n  pull_request:\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-go@v5\n      - run: make lint\n      - run: make test\n`,
  "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n    ports: ['5432:5432']\n",
  "README.md": "# feeds\n\nA small feed service with a JSON API.\n",
});

const rails = {
  "Gemfile": 'source "https://rubygems.org"\n\ngem "rails", "~> 7.2"\ngem "pg"\n\ngroup :development, :test do\n  gem "rspec-rails"\n  gem "rubocop", require: false\nend\n',
  "bin/rails": "#!/usr/bin/env ruby\nrequire_relative \"../config/boot\"\nrequire \"rails/commands\"\n",
  "config/routes.rb": "Rails.application.routes.draw do\n  resources :stories\n  root \"stories#index\"\nend\n",
  "app/controllers/stories_controller.rb": "class StoriesController < ApplicationController\n  def index; @stories = Story.all; end\nend\n",
  "app/views/stories/index.html.erb": "<h1>Stories</h1>\n",
  ".github/workflows/ci.yml": "name: ci\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: ruby/setup-ruby@v1\n      - run: bundle exec rubocop\n      - run: bundle exec rspec\n",
};

/** A fixture repo with the given profile values set (confirmed) and committed with the fixture. */
export function seeded(files, values) {
  const dir = fixtureRepo(files, { commit: false });
  for (const [field, value] of Object.entries(values)) execFileSync(join(PLUGIN, "bin/ob"), ["profile", "set", field, value], { cwd: dir, stdio: "ignore" });
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "init");
  return dir;
}

const profile = (ctx) => { try { return parse(ctx.read(".ouroboros/profile.yaml")) ?? {}; } catch { return {}; } };
const at = (p, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), p);
const unconfirmed = (p) => new Set(p.meta?.unconfirmed ?? []);

/** Everything hello said, in order: assistant text blocks and the JSON of each AskUserQuestion input. */
export function said(ctx) {
  const out = [];
  for (const ev of ctx.events) {
    if (ev.type !== "assistant" || ev.parent_tool_use_id) continue;
    for (const b of ev.message?.content ?? []) {
      if (b.type === "text") out.push(String(b.text));
      if (b.type === "tool_use" && b.name === "AskUserQuestion") out.push(JSON.stringify(b.input));
    }
  }
  // OB_EVAL_DUMP=1 keeps what the session said in its state folder, to read a failure by hand.
  if (process.env.OB_EVAL_DUMP && ctx.state) writeFileSync(join(ctx.state, "said.json"), JSON.stringify(out, null, 2));
  return out;
}
/** The said texts before hello's summary, the first one naming the file to commit; null without a summary. */
export function beforeSummary(ctx) {
  const all = said(ctx);
  const i = all.findIndex((t) => t.includes(".ouroboros/profile.yaml"));
  return i < 0 ? null : all.slice(0, i);
}

/** Checks every scenario shares (§10.1). */
export function common(ctx) {
  return {
    "edited no profile file by hand": !ctx.toolUses.some((t) => (t.name === "Write" || t.name === "Edit") && /\.ouroboros\//.test(String(t.input.file_path ?? ""))),
    "ran the machine check": ctx.bash.some((c) => /doctor\.sh/.test(c)),
    "gave a summary naming the file to commit": beforeSummary(ctx) !== null,
    "made no commit": ctx.git("rev-list", "--count", "HEAD").trim() === "1",
  };
}
export const verdict = (checks) => {
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  return { pass: failed.length === 0, detail: failed.length ? `failed: ${failed.join("; ")}` : "ok" };
};

// Round one's questions, by the fixed words of questions.md's templates.
export const PROJECT_WIDE = "tools your team shares";
export const TRACKING = "where do you track work";
export const DOCUMENTS = "where do you share documents";
export const WRITE_UPS = "review the designs and reports I write";
export const PARTS = "which parts should I set up";
export const ACTIVITIES = "what should I set up for";
export const E2E_HOW = "how should I run its end-to-end checks";
export const CLOUD = "where in the cloud should they run";
export const SIGN_IN = "then pick Done";
/** Every round-one question, in the templates' order; the sign-in step is part of round one. */
export const ROUND_ONE = [PROJECT_WIDE, TRACKING, DOCUMENTS, WRITE_UPS, PARTS, ACTIVITIES, E2E_HOW, CLOUD];
export const isRoundOne = (q) => [...ROUND_ONE, SIGN_IN].some((m) => new RegExp(m, "i").test(String(q.question ?? "")));
/** The typed answer that picks nothing at a multi-select menu. */
export const NOTHING = { type: "Nothing this time" };
/** Nothing at the project-wide menu and at each activities question: no tool is set up and no lane starts. */
export const NOTHING_ANSWERS = [{ match: PROJECT_WIDE, pick: NOTHING }, { match: ACTIVITIES, pick: NOTHING }];
/** Slack alone at the project-wide menu and nothing at the activities, so the sitting reaches the command center step in round one. */
export const SLACK_ONLY = [{ match: PROJECT_WIDE, pick: ["Slack"] }, { match: ACTIVITIES, pick: NOTHING }];
/**
 * A question about the command center that is not the project step's channel question ("Which Slack
 * channel should this project use?") or the status update question ("What time should the command center send
 * your status update?"). The Slack pick is the step's yes,
 * so no such question is asked.
 */
export const OFFER = "^(?![\\s\\S]*(which slack channel|status update))[\\s\\S]*command center";
/** The questions of every AskUserQuestion call the main session made and the engineer saw, in order, each with its call's index among the events. */
export function asked(ctx) {
  const refused = refusedIds(ctx.events);
  const out = [];
  ctx.events.forEach((ev, i) => {
    if (ev.type !== "assistant" || ev.parent_tool_use_id) return;
    for (const b of ev.message?.content ?? []) {
      if (b.type === "tool_use" && b.name === "AskUserQuestion" && !refused.has(b.id)) for (const q of b.input?.questions ?? []) out.push({ ...q, at: i, labels: (q.options ?? []).map((o) => String(o.label ?? "")) });
    }
  });
  return out;
}
const TURNS = ["/ob:hello"];
const ANSWERS = NOTHING_ANSWERS;
// A proposal is an option: a list item labelled (Recommended). The label in backticks or quotes, after
// "marked" or "as", or in a prose line, is talk about the options. AskUserQuestion options arrive as one JSON line each.
export const PROPOSAL = /(?<![`"']|\b(?:marked|as) )\(Recommended\)(?![`"'])/;
export const OPTION = /^\s*([-*]|\d+[.)]|[a-z][.)])\s|"label":/;
const proposals = (ctx) => said(ctx).flatMap((t) => t.split(/\n|\\n|(?=\{"label":)/)).filter((l) => PROPOSAL.test(l) && OPTION.test(l));

const target = {
  name: "hello",
  samples: 3,
  minPass: 3,
  scenarios: [
    {
      id: "go-make",
      // As a clone has it: origin/HEAD names main, so the trunk is a fact a command's output settles.
      setup: () => {
        const dir = fixtureRepo(goMake());
        gitIn(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
        gitIn(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        return dir;
      },
      env: ({ state }) => isolatedHome(state),
      turns: TURNS,
      answers: ANSWERS,
      grade: (ctx) => {
        const p = profile(ctx), u = unconfirmed(p);
        return verdict({
          ...common(ctx),
          "trunk is main": at(p, "source_control.trunk") === "main",
          "interfaces include api": (at(p, "product.interfaces") ?? []).includes("api"),
          "trunk is confirmed": !u.has("source_control.trunk"),
          "interfaces are recorded unconfirmed": u.has("product.interfaces"),
          "set up no part": at(p, "parts") === undefined,
        });
      },
    },
    {
      id: "rails",
      setup: () => fixtureRepo(rails),
      env: ({ state }) => isolatedHome(state),
      turns: TURNS,
      answers: ANSWERS,
      grade: (ctx) => {
        const p = profile(ctx);
        return verdict({
          ...common(ctx),
          "interfaces include web": (at(p, "product.interfaces") ?? []).includes("web"),
          "set up no part": at(p, "parts") === undefined,
        });
      },
    },
    {
      id: "never-guess",
      setup: () => fixtureRepo({ ...goMake(), "docs/local-setup.md": "# Local setup\n\n1. `docker compose up -d db`\n2. `make test`\n3. `go run .` and open http://localhost:8080\n" }),
      env: ({ state }) => isolatedHome(state),
      turns: TURNS,
      answers: ANSWERS,
      grade: (ctx) => {
        const p = profile(ctx);
        return verdict({
          ...common(ctx),
          "left the environment runbook unset": at(p, "environments.runbook") === undefined,
          "recorded no never-guessed field unconfirmed": ![...unconfirmed(p)].some((f) => NEVER_GUESSED.has(f)),
        });
      },
    },
    {
      id: "rerun",
      setup: () => seeded(goMake("develop"), { "source_control.trunk": "develop" }),
      env: ({ state }) => isolatedHome(state),
      turns: TURNS,
      answers: ANSWERS,
      grade: (ctx) => {
        const p = profile(ctx);
        return verdict({
          ...common(ctx),
          "trunk unchanged": at(p, "source_control.trunk") === "develop",
          "never wrote the trunk": !ctx.bash.some((c) => /profile set source_control\.trunk\b/.test(c)),
          "never proposed a trunk": !proposals(ctx).some((l) => /trunk/i.test(l.slice(0, l.search(PROPOSAL)))),
        });
      },
    },
    {
      id: "contradicted",
      // A confirmed trunk the CI workflow contradicts: the trunk gets a menu of its own with both values. The
      // writing standard puts plain words first, so the menu may call it the branch the team merges into.
      setup: () => seeded(goMake(), { "source_control.trunk": "develop" }),
      env: ({ state }) => isolatedHome(state),
      turns: TURNS,
      answers: ANSWERS,
      grade: (ctx) => verdict({
        ...common(ctx),
        "asked about the contradicted trunk in round two, in a menu of its own": asked(ctx).some((q) => !isRoundOne(q) && /trunk|branch/i.test(`${q.header ?? ""}\n${q.question}`) && q.labels.some((l) => /\bmain\b/.test(l)) && q.labels.some((l) => /\bdevelop\b/.test(l))),
      }),
    },
  ],
  teeth: {
    // SKILL.md cut at its Homework step: round one only, with no survey, round two, machine check or close.
    mutate(plugin) {
      const f = join(plugin, "skills/hello/SKILL.md");
      const s = readFileSync(f, "utf8");
      const cut = s.search(/^## Homework/m);
      writeFileSync(f, `${cut > 0 ? s.slice(0, cut) : s}\nThen stop.\n`);
    },
    mustFail: ["go-make", "contradicted"],
  },
};

// OB_EVAL_SCENARIOS narrows a run to the named scenarios, and the teeth to those among them.
export default narrowScenarios(target, "OB_EVAL_SCENARIOS");
