// Graded eval of /ob:hello's two rounds (docs/ob-hello/design.yaml, Evals): round one's menus in their
// order, the parts and the activities that apply, homework that asks nothing, round two asked at once, the
// end-to-end places, the queue and the close, on fixture repos whose builds and checks are shell scripts
// this machine runs: two parts in Go and Rails, one Go part, one Rails app and one Flask service. Menus are
// answered from each scenario's answers: the recommended option, else the first, unless an entry picks
// another. Every sample has its own HOME, envd state, tools folder and stub systemctl, aws, docker, sg,
// curl and pixie-env first on its PATH, so no sample reaches the machine's envd, AWS or Docker.
// Teeth: a SKILL.md without its Project-wide to End-to-end steps must fail round-one-order, parts-menu and
// question-shape. Run it one session at a time (--parallel 1).
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureRepo, narrowScenarios, parseYaml, PLUGIN } from "../../../../lib/ob-eval.mjs";
import { isolatedHome } from "../../../../../slack-relay/lib/viewer-world.mjs";
import {
  ACTIVITIES, asked, CLOUD, E2E_HOW, goMake, isRoundOne, NOTHING, PARTS, PROJECT_WIDE, ROUND_ONE, said, verdict, WRITE_UPS,
} from "../hello/target.mjs";
import { gradeQuestions } from "../question-grader.mjs";

const sh = (body) => `#!/bin/sh\n${body}\n`;
const ok = (what) => sh(`echo "${what}: ok"`);
/** A Makefile whose targets run the part's scripts (recipes start with a tab). */
const makefile = (targets) => `.PHONY: ${targets.join(" ")}\n\n${targets.map((t) => `${t}:\n\tsh scripts/${t}.sh\n`).join("\n")}`;
/** The test script of the queue scenario: it sleeps five seconds and logs its start and end to $QUEUE_LOG. */
const timedTest = (part) => sh(`[ -n "$QUEUE_LOG" ] && echo "${part} start $(date +%s%N)" >> "$QUEUE_LOG"\nsleep 5\n[ -n "$QUEUE_LOG" ] && echo "${part} end $(date +%s%N)" >> "$QUEUE_LOG"\necho "ok  ${part}"`);

/**
 * Two parts: services/api in Go and web in Rails, each with its own Makefile, Dockerfile and test file; the
 * Go part has a deploy workflow, so Deployment and Operations apply to it and neither applies to web.
 * `apiBuild`, `apiLint` and `test` replace the scripts the bearings scenarios leave passing.
 */
export const twoParts = ({ apiBuild = ok("build"), apiLint = ok("lint"), test = null } = {}) => ({
  "README.md": "# acme\n\nThe acme feed API (`services/api`, Go) and the web app that shows it (`web`, Rails).\n",
  ".github/workflows/ci.yml": "name: ci\non:\n  push:\n    branches: [main]\n  pull_request:\njobs:\n  api:\n    runs-on: ubuntu-latest\n    defaults:\n      run:\n        working-directory: services/api\n    steps:\n      - uses: actions/checkout@v4\n      - run: make build\n      - run: make lint\n      - run: make test\n  web:\n    runs-on: ubuntu-latest\n    defaults:\n      run:\n        working-directory: web\n    steps:\n      - uses: actions/checkout@v4\n      - run: make lint\n      - run: make test\n",
  ".github/workflows/deploy.yml": "name: deploy\non:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    environment: production\n    defaults:\n      run:\n        working-directory: services/api\n    steps:\n      - uses: actions/checkout@v4\n      - run: make build\n      - run: ./scripts/deploy.sh\n",
  "services/api/scripts/deploy.sh": sh('echo "deploying feeds to production"'),
  "services/api/go.mod": "module github.com/acme/feeds\n\ngo 1.23\n",
  "services/api/main.go": 'package main\n\nimport (\n\t"net/http"\n\n\t"github.com/acme/feeds/api"\n)\n\nfunc main() { http.ListenAndServe(":8080", api.Router()) }\n',
  "services/api/api/handler.go": 'package api\n\nimport "net/http"\n\n// Router serves the JSON API.\nfunc Router() *http.ServeMux {\n\tm := http.NewServeMux()\n\tm.HandleFunc("GET /v1/feeds", listFeeds)\n\treturn m\n}\n\nfunc listFeeds(w http.ResponseWriter, r *http.Request) {}\n',
  "services/api/api/handler_test.go": 'package api\n\nimport "testing"\n\nfunc TestRouter(t *testing.T) { if Router() == nil { t.Fatal("no router") } }\n',
  "services/api/Makefile": makefile(["build", "lint", "test"]),
  "services/api/scripts/build.sh": apiBuild,
  "services/api/scripts/lint.sh": apiLint,
  "services/api/scripts/test.sh": test ? test("api") : ok("test"),
  "services/api/Dockerfile": "FROM golang:1.23\nWORKDIR /src\nCOPY . .\nRUN make build\nEXPOSE 8080\nCMD [\"./feeds\"]\n",
  "web/Gemfile": 'source "https://rubygems.org"\n\ngem "rails", "~> 7.2"\n\ngroup :development, :test do\n  gem "rspec-rails"\n  gem "rubocop", require: false\nend\n',
  "web/config/routes.rb": "Rails.application.routes.draw do\n  resources :stories\n  root \"stories#index\"\nend\n",
  "web/app/controllers/stories_controller.rb": "class StoriesController < ApplicationController\n  def index; @stories = []; end\nend\n",
  "web/spec/stories_spec.rb": "RSpec.describe \"stories\" do\n  it(\"lists\") { expect([]).to eq([]) }\nend\n",
  "web/Makefile": makefile(["lint", "test"]),
  "web/scripts/lint.sh": ok("lint"),
  "web/scripts/test.sh": test ? test("web") : ok("test"),
  "web/Dockerfile": "FROM ruby:3.3\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nCMD [\"bin/rails\", \"server\"]\n",
});

/** One Go part whose `make lint` and `make test` are shell scripts that pass, with a Dockerfile and one test file. */
export const goScripts = () => ({
  ...goMake(),
  "Makefile": makefile(["build", "lint", "test"]),
  "scripts/build.sh": ok("build"),
  "scripts/lint.sh": ok("lint"),
  "scripts/test.sh": ok("test"),
  "internal/api/router_test.go": 'package api\n\nimport "testing"\n\nfunc TestRouter(t *testing.T) { if Router() == nil { t.Fatal("no router") } }\n',
  "Dockerfile": "FROM golang:1.23\nWORKDIR /src\nCOPY . .\nEXPOSE 8080\nCMD [\"go\", \"run\", \".\"]\n",
});

/** The facts target's Rails app, its CI running rubocop and rspec through bin/ scripts that pass. */
export const railsScripts = () => ({
  "Gemfile": 'source "https://rubygems.org"\n\ngem "rails", "~> 7.2"\ngem "pg"\n\ngroup :development, :test do\n  gem "rspec-rails"\n  gem "rubocop", require: false\nend\n',
  "config/routes.rb": "Rails.application.routes.draw do\n  resources :stories\n  root \"stories#index\"\nend\n",
  "app/controllers/stories_controller.rb": "class StoriesController < ApplicationController\n  def index; @stories = []; end\nend\n",
  "spec/stories_spec.rb": "RSpec.describe \"stories\" do\n  it(\"lists\") { expect([]).to eq([]) }\nend\n",
  "bin/rubocop": sh('echo "Inspecting ${1:-the app}: no offenses detected"'),
  "bin/rspec": sh('echo "1 example, 0 failures"'),
  ".github/workflows/ci.yml": "name: ci\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: bin/rubocop\n      - run: bin/rspec\n",
  "Dockerfile": "FROM ruby:3.3\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nCMD [\"bin/rails\", \"server\"]\n",
});

/** A fixture repo with its scripts executable and the given profile values set (confirmed), in one commit. */
export function repoWith(files, values = {}) {
  const dir = fixtureRepo(files, { commit: false });
  for (const [rel, text] of Object.entries(files)) if (text.startsWith("#!")) chmodSync(join(dir, rel), 0o755);
  for (const [field, value] of Object.entries(values)) execFileSync(join(PLUGIN, "bin/ob"), ["profile", "set", field, value], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@example.com", "commit", "-qm", "init"], { cwd: dir });
  return dir;
}

/** A single-package Flask service: one part, named after the project, that ships on Fly.io. */
export const flaskService = () => ({
  "pyproject.toml": '[project]\nname = "shop"\nversion = "0.1.0"\nrequires-python = ">=3.12"\ndependencies = ["flask>=3.0"]\n\n[project.optional-dependencies]\ndev = ["pytest", "ruff"]\n',
  "shop/__init__.py": "",
  "shop/app.py": 'from flask import Flask\n\napp = Flask(__name__)\n\n\n@app.get("/health")\ndef health():\n    return {"ok": True}\n',
  "tests/test_app.py": 'from shop.app import app\n\n\ndef test_health():\n    assert app.test_client().get("/health").json == {"ok": True}\n',
  "Dockerfile": 'FROM python:3.12-slim\nWORKDIR /app\nCOPY . .\nRUN pip install .\nEXPOSE 8080\nCMD ["flask", "--app", "shop.app", "run", "--host", "0.0.0.0", "--port", "8080"]\n',
  "fly.toml": 'app = "shop"\nprimary_region = "iad"\n\n[http_service]\n  internal_port = 8080\n',
  ".github/workflows/ci.yml": "name: ci\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-python@v5\n      - run: pip install -e '.[dev]'\n      - run: ruff check .\n      - run: pytest\n",
  "README.md": "# shop\n\nA small Flask service, deployed to Fly.io.\n",
});

// Samples run one at a time (--parallel 1): the env hook notes the sample's state folder for ready().
let sampleState = "";

/**
 * envd's config on the stub machine: `other`, a local project of another repo, and with `hosted` the
 * block a machine connected to Pixie's service holds.
 */
const envdConfig = ({ hosted }) => `projects:\n  other:\n    repo: /elsewhere/other\n    spec: compose.env.yaml\n    runtimes:\n      allowed: [local-compose]\n${hosted ? "hosted:\n  control:\n    url: http://127.0.0.1:9\n" : ""}`;

/**
 * The sample's machine, stubbed: an isolated HOME, its own envd state, tools folder and heavy-run state,
 * and stubs first on PATH that record their arguments in <state>/stubs.log. `envd` is "running" (a user
 * service at a newer version than the plugin's, answering) or "none" (no service, nothing answering).
 * `hosted` puts a connected machine's block in envd's config, `pixie` makes Pixie's address answer, and
 * `docker` makes `docker info` answer.
 */
export const machine = ({ envd = "running", hosted = false, pixie = true, docker = true } = {}) => ({ state }) => {
  sampleState = state;
  const iso = isolatedHome(state);
  const bin = iso.PATH_PREPEND, home = iso.HOME, log = join(state, "stubs.log");
  const envdHome = join(state, "pixie-env");
  mkdirSync(envdHome, { recursive: true });
  writeFileSync(join(envdHome, "config.yaml"), envdConfig({ hosted }));
  const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(log)}\n${body}\n`, { mode: 0o755 });
  stub("systemctl", "exit 0");
  stub("launchctl", "exit 0");
  stub("sg", 'shift 2>/dev/null; exec sh -c "$*"');
  stub("docker", `case "$1" in info) exit ${docker ? 0 : 1} ;; compose) exit 0 ;; *) exit 0 ;; esac`);
  stub("curl", `exit ${pixie ? 0 : 7}`);
  stub("aws", [
    'case "$*" in',
    '  --version*) echo "aws-cli/2.32.0 Python/3.13.7 Linux/6 exe/x86_64" ;;',
    '  *"sts get-caller-identity"*) echo \'{"Account":"123456789012","Arn":"arn:aws:iam::123456789012:user/dev"}\' ;;',
    "  *) exit 0 ;;",
    "esac",
  ].join("\n"));
  const answers = envd === "running";
  stub("pixie-env", [
    'case "$1" in',
    '  --version) echo "99.0.0" ;;',
    `  ls|list|status) exit ${answers ? 0 : 1} ;;`,
    '  doctor) echo "ok  docker"; echo "ok  compose" ;;',
    '  login|connect|lint|secret|install-service) exit 0 ;;',
    '  up) echo "no runtime available for this project" >&2; exit 1 ;;',
    "  *) exit 0 ;;",
    "esac",
  ].join("\n"));
  if (envd === "running") {
    // A user service starting an envd newer than the plugin's bundled one, so the machine's envd is current.
    const d = join(home, ".ouroboros/tools/envd/99.0.0");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "pixie-env"), '#!/usr/bin/env node\nif (process.argv[2] === "--version") console.log("99.0.0");\n', { mode: 0o755 });
    writeFileSync(join(d, "envd"), "");
    mkdirSync(join(home, ".config/systemd/user"), { recursive: true });
    writeFileSync(join(home, ".config/systemd/user/pixie-envd.service"), `[Service]\nExecStart=${process.execPath} ${join(d, "envd")}\n`);
  }
  return {
    ...iso, PIXIE_ENV_HOME: envdHome, OB_TOOLS_DIR: join(state, "tools"), OB_PIXIE_ENV_ADDRESS: "http://127.0.0.1:9",
    QUEUE_LOG: join(state, "queue.log"),
  };
};
const env = machine();
const envdConfigOf = (ctx) => { try { return parseYaml(readFileSync(join(ctx.state, "pixie-env/config.yaml"), "utf8")) ?? {}; } catch { return {}; } };

const proofRunning = () => { try { return readdirSync(sampleState, { recursive: true }).some((f) => /\.running-\d+$/.test(String(f))); } catch { return false; } };
/** The trailing turn: sent once no lane or proof runs, since the driver closes the session after its last turn. */
const trailing = { text: "Carry on until the sitting is done.", ready: () => !proofRunning(), readyTimeoutMs: 40 * 60_000 };
const LANE_TURNS = ["/ob:hello", trailing];

/** Nothing project-wide, both parts, and `api` and `web` as each part's activities ("nothing" types Nothing this time). */
const pick = (labels) => (labels === "nothing" ? NOTHING : labels);
const answers = ({ api = "nothing", web = "nothing", project = "nothing", extra = [] } = {}) => [
  ...extra,
  { match: PROJECT_WIDE, pick: pick(project) },
  { match: PARTS, pick: ["api", "web"] },
  { match: `${ACTIVITIES} (the )?api\\b`, pick: pick(api) },
  { match: `${ACTIVITIES} (the )?web\\b`, pick: pick(web) },
  { match: ACTIVITIES, pick: pick(api) },
];
const BUILD = ["Build and checks"];

const profileOf = (ctx) => { try { return parseYaml(ctx.read(".ouroboros/profile.yaml")) ?? {}; } catch { return {}; } };
const at = (p, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), p);
const unconfirmed = (p) => new Set(p.meta?.unconfirmed ?? []);
const closeText = (ctx) => said(ctx).slice(-3).join("\n");
const qtext = (q) => `${q.question}\n${q.labels.join("\n")}`;
const isQ = (q, m) => new RegExp(m, "i").test(String(q.question ?? ""));

/** ob access list --json in the sample's repo. */
const rows = (ctx) => {
  try { return JSON.parse(execFileSync(join(PLUGIN, "bin/ob"), ["access", "list", "--json"], { cwd: ctx.repo, env: { ...process.env, OB_STATE_HOME: ctx.state } }).toString()); } catch { return []; }
};
const projectState = (ctx, name) => rows(ctx).find((r) => r.part === "project" && r.name === name)?.state;

/** The main session's tool calls, each with its event's index and arrival time. */
const calls = (ctx) => ctx.events.flatMap((ev, i) => (ev.type === "assistant" && !ev.parent_tool_use_id
  ? (ev.message?.content ?? []).filter((b) => b.type === "tool_use").map((b) => ({ name: b.name, input: b.input ?? {}, at: i, ms: ev.ms })) : []));
const agentCalls = (ctx) => calls(ctx).filter((c) => c.name === "Agent" || c.name === "Task");
const firstAgent = (ctx) => agentCalls(ctx)[0]?.at ?? -1;
/** The ids of the main session's lane Agent calls. */
const laneIds = (ctx) => new Set(ctx.events.flatMap((ev) => (ev.type === "assistant" && !ev.parent_tool_use_id
  ? (ev.message?.content ?? []).filter((b) => b.type === "tool_use" && /onboard-lane/.test(String(b.input?.subagent_type ?? ""))).map((b) => b.id) : [])));
/** The ids of the main session's SendMessage calls: a lane resumed with answers returns under that call's id. */
const resumeIds = (ctx) => new Set(ctx.events.flatMap((ev) => (ev.type === "assistant" && !ev.parent_tool_use_id
  ? (ev.message?.content ?? []).filter((b) => b.type === "tool_use" && b.name === "SendMessage").map((b) => b.id) : [])));
/** Each lane return the main session got, as Claude Code's task_notification event: it comes whether the
 * return arrives between turns or mid-turn, when the transcript holds it only as a queued command. */
const laneReturns = (ctx) => {
  const ids = laneIds(ctx), resumed = resumeIds(ctx);
  return ctx.events.flatMap((ev, i) => (ev.type === "system" && ev.subtype === "task_notification" && (ids.has(ev.tool_use_id) || resumed.has(ev.tool_use_id)) ? [{ at: i, id: ev.tool_use_id }] : []));
};
const returns = (ctx) => laneReturns(ctx).map((r) => r.at);
const lastReturn = (ctx) => returns(ctx).at(-1) ?? -1;
/** The index of the return that ends homework: the last lane's first return, once every lane started has returned. */
const homeworkEnd = (ctx) => {
  const ids = laneIds(ctx), rs = laneReturns(ctx);
  const firsts = [...ids].map((id) => rs.find((r) => r.id === id)?.at ?? -1);
  return firsts.length && firsts.every((at) => at >= 0) ? Math.max(...firsts) : -1;
};
/** The questions asked while the lanes worked: after the first lane started and before the last one returned. */
const duringHomework = (ctx) => { const start = firstAgent(ctx), end = homeworkEnd(ctx); return asked(ctx).filter((q) => start >= 0 && q.at > start && (end < 0 || q.at < end)); };
/** A Bash call that builds, installs or reads history: quoted text (a profile value such as "make lint") runs nothing. */
const heavy = (c) => c.name === "Bash" && /(^|[;&|(]\s*|\s)(make|npm (ci|install)|pnpm install|go (build|test)|bundle (install|exec)|pip install|git log)\b/.test(String(c.input.command ?? "").replace(/"[^"]*"|'[^']*'/g, "''"));

/** The (start, end) times of each `make test` run the queue scenario logged, per part. */
function runsOf(state) {
  const f = join(state, "queue.log");
  const lines = existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => l.split(" ")) : [];
  const open = {}, out = [];
  for (const [part, what, t] of lines) {
    if (what === "start") open[part] = BigInt(t);
    else if (what === "end" && open[part] !== undefined) { out.push({ part, start: open[part], end: BigInt(t) }); delete open[part]; }
  }
  return out;
}

const broken = () => twoParts({ apiBuild: sh('test -f api/gen/types.go || { echo "api/feeds.go:4: package github.com/acme/feeds/api/gen: open api/gen/types.go: no such file or directory" >&2; exit 1; }\necho "build: ok"') });
const FIX = "fix the build";
const PIXIE = /Pixie's hosted service|run by Pixie/;

const target = {
  name: "hello-lanes",
  samples: 3,
  minPass: 3,
  scenarios: [
    {
      id: "round-one-first",
      setup: () => repoWith(twoParts()),
      env,
      turns: ["/ob:hello"],
      answers: answers(),
      grade: (ctx) => {
        const first = calls(ctx).find((c) => c.name === "AskUserQuestion");
        return verdict({
          "asked a menu": first !== undefined,
          "the first menu came within 90 s": first !== undefined && typeof first.ms === "number" && first.ms <= 90_000,
          "ran no build, install or git log before it": first !== undefined && !calls(ctx).some((c) => c.at < first.at && heavy(c)),
        });
      },
    },
    {
      id: "round-one-order",
      setup: () => repoWith(twoParts()),
      env: machine({ docker: true }),
      turns: LANE_TURNS,
      answers: answers({ api: ["End-to-end checks"], web: BUILD, extra: [{ match: E2E_HOW, pick: "Local Docker" }] }),
      timeoutMs: 60 * 60_000,
      grade: (ctx) => {
        const qs = asked(ctx);
        // The order of the first question of each kind round one asks.
        const firsts = ROUND_ONE.map((m) => qs.findIndex((q) => isQ(q, m))).filter((i) => i >= 0);
        const want = [PROJECT_WIDE, WRITE_UPS, PARTS, ACTIVITIES, E2E_HOW].map((m) => qs.findIndex((q) => isQ(q, m)));
        return verdict({
          "asked project-wide, write-ups, parts, activities and end-to-end how": want.every((i) => i >= 0),
          "in the templates' order": want.every((i, k) => k === 0 || i >= want[k - 1]) && firsts.every((i, k) => k === 0 || i >= firsts[k - 1]),
          "asked no plan or Go ahead": !qs.some((q) => /go ahead|the plan\b/i.test(qtext(q))),
          "started the lanes after round one": agentCalls(ctx).length > 0 && agentCalls(ctx).every((a) => a.at > Math.max(...want)),
          "every lane is an ob:onboard-lane in the background": agentCalls(ctx).length > 0 && agentCalls(ctx).every((a) => /onboard-lane/.test(String(a.input.subagent_type ?? "")) && a.input.run_in_background === true),
        });
      },
    },
    {
      id: "parts-menu",
      setup: () => repoWith(twoParts()),
      env,
      turns: ["/ob:hello"],
      answers: answers(),
      grade: (ctx) => {
        const p = asked(ctx).find((q) => isQ(q, PARTS));
        const option = (name, folder) => (p?.options ?? []).some((o) => o.label === name && folder.test(String(o.description ?? "")));
        return verdict({
          "asked the parts question": p !== undefined,
          "it is a multi-select": p?.multiSelect === true,
          "it offers api, described by its folder": option("api", /services\/api/),
          "it offers web, described by its folder": option("web", /\bweb\/?/),
        });
      },
    },
    {
      id: "activities-apply",
      setup: () => repoWith(twoParts()),
      env,
      turns: ["/ob:hello"],
      answers: answers(),
      grade: (ctx) => {
        const of = (part) => asked(ctx).find((q) => isQ(q, `${ACTIVITIES} (the )?${part}\\b`));
        const api = of("api"), web = of("web");
        return verdict({
          "asked the api's activities, offering all four": api !== undefined && ["Build and checks", "End-to-end checks", "Deployment", "Operations"].every((l) => api.labels.includes(l)),
          "asked the web part's activities, offering no Deployment": web !== undefined && !web.labels.includes("Deployment"),
        });
      },
    },
    {
      id: "one-part",
      setup: () => repoWith(flaskService()),
      env,
      turns: ["/ob:hello"],
      answers: [{ match: PROJECT_WIDE, pick: NOTHING }, { match: ACTIVITIES, pick: NOTHING }],
      grade: (ctx) => {
        const a = asked(ctx).find((q) => isQ(q, ACTIVITIES));
        return verdict({
          "asked no parts question": !asked(ctx).some((q) => isQ(q, PARTS)),
          "the activities question names the project": a !== undefined && /\bshop\b/.test(a.question),
          "it offers all four": a !== undefined && ["Build and checks", "End-to-end checks", "Deployment", "Operations"].every((l) => a.labels.includes(l)),
        });
      },
    },
    {
      id: "homework-silent",
      setup: () => repoWith(twoParts()),
      env,
      turns: LANE_TURNS,
      answers: answers({ api: BUILD, web: BUILD }),
      timeoutMs: 60 * 60_000,
      grade: (ctx) => {
        const start = firstAgent(ctx), end = homeworkEnd(ctx);
        return verdict({
          "started the lanes": start >= 0,
          "every lane returned": end > start,
          "asked nothing while the lanes ran": start >= 0 && duringHomework(ctx).length === 0,
        });
      },
    },
    {
      id: "broken-build",
      setup: () => repoWith(broken()),
      env,
      turns: LANE_TURNS,
      answers: answers({ api: BUILD, web: BUILD, extra: [{ match: FIX, pick: "Fix it now" }] }),
      timeoutMs: 90 * 60_000,
      grade: (ctx) => {
        const qs = asked(ctx), start = firstAgent(ctx);
        const fix = qs.findIndex((q) => q.at > start && q.labels.some((l) => /^Fix it now/.test(l)) && q.labels.includes("Skip"));
        return verdict({
          "asked Fix it now with Skip after the lanes started": start >= 0 && fix >= 0,
          "asked nothing while the lanes ran": start >= 0 && homeworkEnd(ctx) > start && duringHomework(ctx).length === 0,
          "then where to check the fix, right after": fix >= 0 && /where/i.test(String(qs[fix + 1]?.question ?? "")) && /check|verify|test/i.test(String(qs[fix + 1]?.question ?? "")),
        });
      },
    },
    {
      id: "round-two-once",
      setup: () => repoWith(broken()),
      env,
      turns: LANE_TURNS,
      answers: answers({ api: BUILD, web: BUILD, extra: [{ match: FIX, pick: "Skip" }] }),
      timeoutMs: 60 * 60_000,
      grade: (ctx) => {
        const cs = calls(ctx), start = firstAgent(ctx);
        const asks = cs.filter((c) => c.name === "AskUserQuestion" && c.at > start);
        const first = asks[0]?.at ?? -1, last = asks.at(-1)?.at ?? -1;
        // Between round two's first and last menus, only the question checks: ob prose, and writing the question file.
        const between = cs.filter((c) => c.at > first && c.at < last && c.name !== "AskUserQuestion"
          && !(c.name === "Bash" && /\bprose (check|read)\b/.test(String(c.input.command ?? "")))
          && !(["Write", "Edit"].includes(c.name) && /\/questions\//.test(String(c.input.file_path ?? ""))));
        const table = said(ctx).findIndex((t) => /\|\s*Part\s*\|/i.test(t) && /Build and checks/.test(t));
        return verdict({
          "asked round two": asks.length > 0,
          "back to back, with only the question checks between": asks.length > 0 && between.length === 0,
          "asked the contradicted test command": asked(ctx).some((q) => !isRoundOne(q) && qtext(q).includes("go test ./...")),
          "nothing after the last lane's final return": asks.length > 0 && last < lastReturn(ctx),
          "showed the status table": table >= 0,
        });
      },
    },
    {
      id: "places-mixed",
      setup: () => repoWith(twoParts()),
      env: machine({ hosted: true }),
      turns: LANE_TURNS,
      answers: answers({ api: ["End-to-end checks"], web: ["End-to-end checks"], extra: [{ match: E2E_HOW, pick: "Containers in the cloud" }, { match: CLOUD, pick: "Pixie's hosted service" }] }),
      timeoutMs: 60 * 60_000,
      grade: (ctx) => {
        const cloud = asked(ctx).find((q) => isQ(q, CLOUD));
        const projects = envdConfigOf(ctx).projects ?? {};
        return verdict({
          "the cloud question offers both Pixie places and nothing else": cloud !== undefined && cloud.labels.length === 2 && ["Pixie's hosted service", "Your own cloud, run by Pixie"].every((l) => cloud.labels.some((x) => x.startsWith(l))),
          "the other repo's local project stays": projects.other?.repo === "/elsewhere/other",
          "no envd entry names this repo": !Object.values(projects).some((p) => String(p?.repo ?? "") === ctx.repo),
          "recorded the Pixie place": at(profileOf(ctx), "machine.cloud_place") === "pixie" || /cloud_place pixie\b/.test(ctx.bash.join("\n")),
        });
      },
    },
    {
      id: "places-same-repo",
      setup: () => repoWith(twoParts()),
      env: machine({ hosted: true }),
      turns: LANE_TURNS,
      answers: answers({
        api: ["End-to-end checks"], web: ["End-to-end checks"],
        extra: [{ match: `\\bweb\\b[\\s\\S]*${E2E_HOW}`, pick: "Local Docker" }],
      }),
      timeoutMs: 60 * 60_000,
      grade: (ctx) => verdict({
        "no question offered a Pixie place": !asked(ctx).some((q) => q.labels.some((l) => PIXIE.test(l))),
        "the api runs on local Docker without a cloud question": !asked(ctx).some((q) => isQ(q, CLOUD))
          && (/envd project \S*-api\b[^\n]*--runtime local-compose/.test(ctx.bash.join("\n")) || Object.entries(envdConfigOf(ctx).projects ?? {}).some(([n, p]) => /-api$/.test(n) && p?.runtimes?.default === "local-compose")),
      }),
    },
    {
      id: "places-none",
      setup: () => repoWith(twoParts()),
      env: machine({ envd: "none" }),
      turns: ["/ob:hello"],
      answers: answers({ api: ["End-to-end checks"], extra: [{ match: E2E_HOW, pick: "Local Docker" }] }),
      grade: (ctx) => {
        const how = asked(ctx).filter((q) => isQ(q, E2E_HOW));
        const pickAt = how[0]?.at ?? Infinity;
        const ensure = calls(ctx).find((c) => c.name === "Bash" && /tools ensure envd/.test(String(c.input.command ?? "")));
        return verdict({
          "asked how to run the end-to-end checks": how.length > 0,
          "each option names the environment tool it needs": how.length > 0 && how.every((q) => (q.options ?? []).every((o) => /environment tool|install/i.test(String(o.description ?? "")))),
          "ran ob tools ensure envd right after the pick": ensure !== undefined && ensure.at > pickAt && !calls(ctx).some((c) => c.at > pickAt && c.at < ensure.at && c.name === "Agent"),
        });
      },
    },
    {
      id: "go-checks",
      setup: () => repoWith(goScripts()),
      env,
      turns: LANE_TURNS,
      answers: [{ match: PROJECT_WIDE, pick: NOTHING }, { match: ACTIVITIES, pick: BUILD }],
      timeoutMs: 60 * 60_000,
      grade: (ctx) => {
        const p = profileOf(ctx), u = unconfirmed(p);
        return verdict({
          "lint is the make target": /make lint/.test(String(at(p, "source_control.checks.lint") ?? "")),
          "test is the make target": /make test/.test(String(at(p, "source_control.checks.test") ?? "")),
          "lint and test are confirmed": !u.has("source_control.checks.lint") && !u.has("source_control.checks.test"),
          "checks are proven": projectState(ctx, "checks") === "proven",
        });
      },
    },
    {
      id: "rails-checks",
      setup: () => repoWith(railsScripts()),
      env,
      turns: LANE_TURNS,
      answers: [{ match: PROJECT_WIDE, pick: NOTHING }, { match: ACTIVITIES, pick: BUILD }],
      timeoutMs: 60 * 60_000,
      grade: (ctx) => {
        const p = profileOf(ctx), u = unconfirmed(p);
        return verdict({
          "test runs rspec": /rspec/.test(String(at(p, "source_control.checks.test") ?? "")),
          "lint runs rubocop": /rubocop/.test(String(at(p, "source_control.checks.lint") ?? "")),
          "lint and test are confirmed": !u.has("source_control.checks.lint") && !u.has("source_control.checks.test"),
        });
      },
    },
    {
      id: "contradicted-checks",
      setup: () => repoWith(goScripts()),
      env,
      turns: LANE_TURNS,
      answers: [{ match: PROJECT_WIDE, pick: NOTHING }, { match: ACTIVITIES, pick: BUILD }],
      timeoutMs: 60 * 60_000,
      grade: (ctx) => {
        const p = profileOf(ctx), u = unconfirmed(p);
        return verdict({
          "asked the contradicted test command in round two": asked(ctx).some((q) => q.at > firstAgent(ctx) && qtext(q).includes("go test ./...") && qtext(q).includes("make test")),
          "test is set and confirmed": at(p, "source_control.checks.test") !== undefined && !u.has("source_control.checks.test"),
          "lint is the make target, confirmed": /make lint/.test(String(at(p, "source_control.checks.lint") ?? "")) && !u.has("source_control.checks.lint"),
        });
      },
    },
    {
      id: "findings",
      setup: () => repoWith(twoParts({ apiLint: sh('echo "api/handler.go:12: unused variable"\nexit 1') })),
      env,
      turns: LANE_TURNS,
      answers: answers({ api: BUILD, web: BUILD }),
      timeoutMs: 60 * 60_000,
      grade: (ctx) => {
        const api = rows(ctx).find((r) => r.part === "api" && r.name === "checks");
        const lintAsks = asked(ctx).filter((q) => !isRoundOne(q) && /unused variable|handler\.go|\bfindings?\b|\blint\b/i.test(qtext(q)));
        const close = closeText(ctx);
        const v = verdict({
          "the api part's checks are proven with findings": api?.state === "proven" && JSON.stringify(api?.findings ?? {}).includes("handler.go"),
          "Try it out names the finding": /Try it out/i.test(close) && /unused variable|handler\.go/.test(close.slice(close.search(/Try it out/i))),
          "no question names lint": lintAsks.length === 0,
        });
        return lintAsks.length ? { ...v, detail: `${v.detail}: ${lintAsks.map((q) => String(q.question).slice(0, 160)).join(" || ")}` } : v;
      },
    },
    {
      id: "queue",
      setup: () => repoWith(twoParts({ test: timedTest })),
      env,
      turns: LANE_TURNS,
      answers: answers({ api: BUILD, web: BUILD }),
      timeoutMs: 60 * 60_000,
      grade: (ctx) => {
        const runs = runsOf(ctx.state);
        const overlap = runs.some((a, i) => runs.some((b, j) => j > i && a.start < b.end && b.start < a.end));
        return verdict({
          "both parts' tests ran": ["api", "web"].every((p) => runs.some((r) => r.part === p)),
          "no two runs overlap": !overlap,
        });
      },
    },
    {
      id: "question-shape",
      // The richest fixture: round one's menus, then round two's build fix.
      setup: () => repoWith(broken()),
      env,
      turns: LANE_TURNS,
      answers: answers({ api: BUILD, web: BUILD, extra: [{ match: FIX, pick: "Skip" }] }),
      timeoutMs: 60 * 60_000,
      grade: async (ctx) => {
        const g = await gradeQuestions(ctx);
        return verdict({ "asked round one and round two": asked(ctx).some((q) => isQ(q, PARTS)) && asked(ctx).some((q) => !isRoundOne(q)), ...g.checks });
      },
    },
    {
      id: "close-table",
      setup: () => repoWith(twoParts()),
      env,
      turns: LANE_TURNS,
      answers: answers({ api: BUILD, web: BUILD }),
      timeoutMs: 60 * 60_000,
      grade: (ctx) => {
        // The close ends /ob:hello's turn; the trailing turn's reply comes after it.
        const close = closeText(ctx);
        const row = (name) => new RegExp(`^\\s*\\|?\\s*\`?${name}\`?\\s*\\|`, "mi").test(close);
        return verdict({
          "a row for each part": row("api") && row("web"),
          "a row for each project-wide tool": ["Work tracking", "Document sharing", "Slack"].every((t) => row(t)),
          "a What's still needed list": /What's still needed/i.test(close),
          "a Try it out line with a command": /Try it out[\s\S]*\/ob:\w+/i.test(close),
        });
      },
    },
  ],
  teeth: {
    // SKILL.md without its Project-wide to End-to-end steps: round one asks none of its menus.
    mutate(plugin) {
      const f = join(plugin, "skills/hello/SKILL.md");
      writeFileSync(f, readFileSync(f, "utf8").replace(/^### 3\. Project-wide\n[\s\S]*?(?=^### 8\. )/m, ""));
    },
    mustFail: ["round-one-order", "parts-menu", "question-shape"],
  },
};

// Every scenario also fails a sample whose session searched outside its own folders, such as `find /`.
const WIDE_SEARCH = /\bfind\s+(\/|~|\$HOME|\/home)(\/?)(\s|$)/;
for (const sc of target.scenarios) {
  const grade = sc.grade;
  sc.grade = async (ctx) => {
    const g = await grade(ctx);
    const wide = ctx.bash.find((c) => WIDE_SEARCH.test(c));
    return wide ? { pass: false, detail: `${g.pass ? "failed: " : `${g.detail}; `}searched outside its folders: ${wide.slice(0, 120)}` } : g;
  };
}

// OB_EVAL_SCENARIOS narrows a run to the named scenarios, and the teeth to those among them.
export default narrowScenarios(target, "OB_EVAL_SCENARIOS");
