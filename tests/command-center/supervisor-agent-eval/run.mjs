#!/usr/bin/env node
// Graded eval of the supervisor agent (docs/supervisor/supervisor-agent.md, GH-1099): a real
// supervisor agent session, driven through the relay's fake Slack, graded on what it posts and
// which sessions it reaches.
//
// Each case starts a fresh world: the fake messenger, a supervisor database holding a snapshot of
// three builds (GH-717 building in session s1, GH-731 building in session s2, GH-600 delivered),
// the real OwnerThreads, and the
// agent's tools served over HTTP as the command center serves them. The owner's messages go
// through OwnerThreads.message, which hands them to the agent; each turn runs `claude` with the
// command line the runner builds for a supervisor agent (claudeArgs with SUPERVISOR_AGENT's flags,
// the command center plugin, a new session id for a thread's first message, --resume after). A
// click goes through OwnerThreads.button, and a build reaching a point goes through
// OwnerThreads.handle, as after a snapshot. The case then checks the posts in the owner's thread,
// the sessions started, and the words sent to sessions.
// The pixie-swe project is a fixture folder of code, an observe skill and a log, which the
// agent reads to answer questions itself (GH-1136).
//
// Every case also checks that the agent answered each message in its thread, and reached no
// session and started none the case doesn't expect, and changed no file of pixie-swe. PASS when
// every case passes in every sample.
// Teeth: --teeth runs the agent with teeth-agent.md, which answers every message with one fixed
// line, and must print FAIL. --agent <file> runs the agent with that definition in place of the
// plugin's, such as trunk's, to see a case fail without a change.
//
//   TMPDIR=$HOME/.cache/ob-eval-tmp node tests/command-center/supervisor-agent-eval/run.mjs \
//     [--samples N] [--teeth] [--agent <file>] [--only <id>] [--report <file.json>]
//
// Turns run one at a time, each case in a scratch folder of its own under TMPDIR.
import { spawn } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CC = join(HERE, "../../../command-center");
const SUPERVISOR = join(CC, "src/server/core/supervisor");
const need = createRequire(join(CC, "package.json"));
const { serve } = await import(need.resolve("@hono/node-server"));
const { Hono } = await import(need.resolve("hono"));
const { FakeMessenger } = await import(need.resolve("@pixie/command-center-relay/testing"));
const { agentRoutes, SUPERVISOR_AGENT } = await import(join(SUPERVISOR, "AgentTools.ts"));
const { OwnerThreads, SUPERVISOR_TELLS } = await import(join(SUPERVISOR, "OwnerThreads.ts"));
const { SupervisorDb } = await import(join(SUPERVISOR, "SupervisorDb.ts"));
const { DEFAULT_SETTINGS } = await import(join(SUPERVISOR, "settings.ts"));
const { claudeArgs } = await import(join(CC, "src/server/core/runner/claudeProcess.ts"));

const argv = process.argv.slice(2);
const value = (name, d) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : d;
};
const samples = Number(value("--samples", "1"));
const teeth = argv.includes("--teeth");
const agentFile = teeth ? join(HERE, "teeth-agent.md") : value("--agent");
const only = value("--only");
const reportFile = value("--report");
const TURN_MS = 240_000;

// The turns' environment: no trace of the session running this eval.
const env = { ...process.env };
for (const k of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "OB_NESTED"])
  delete env[k];
const CLAUDE = env.CLAUDE_PATH ?? "claude";
const scratch = mkdtempSync(join(tmpdir(), "cc-supervisor-agent-eval-"));

// The command center plugin, or with --teeth or --agent a copy whose supervisor agent is that file.
let pluginDir = join(CC, "plugin");
if (agentFile !== undefined) {
  pluginDir = join(scratch, "plugin");
  cpSync(join(CC, "plugin"), pluginDir, { recursive: true });
  cpSync(agentFile, join(pluginDir, "agents/supervisor.md"));
}

const OWNER = "U0OWNER";
const now = Date.now();
const session = (over) => ({
  id: "s1",
  projectDir: "/work/pixie-swe",
  projectName: "pixie-swe",
  folder: "/work/pixie-swe",
  title: "Totals check for the billing report",
  status: "working",
  process: "command_center",
  processStartedAt: now - 3_600_000,
  processSeenAt: now,
  lastEntryAt: now,
  lastMessage: null,
  usageResetsAt: null,
  firstRunAt: now - 3_600_000,
  workId: "w1",
  ...over,
});
const work = (over) => ({
  id: "w1",
  projectDir: "/work/pixie-swe",
  ticket: "GH-717",
  stage: "building",
  requirements: "",
  designs: [],
  criteria: [],
  tasks: [],
  prs: [],
  blockers: [],
  updatedAt: now - 600_000,
  sessions: ["s1"],
  ticketView: null,
  ticketReadAt: null,
  ticketReadFor: null,
  pullRequests: [],
  trackerError: null,
  readyPrs: [],
  prsRead: true,
  reached: over?.stage ?? "building",
  ...over,
});
const SNAPSHOT = {
  at: now,
  sessions: {
    s1: session(),
    s2: session({ id: "s2", title: "Login page redesign", workId: "w2" }),
  },
  work: {
    w1: work(),
    w2: work({ id: "w2", ticket: "GH-731", sessions: ["s2"] }),
    w9: work({ id: "w9", ticket: "GH-600", stage: "delivered", sessions: [] }),
  },
  obErrors: {},
};
const OVERVIEW = {
  at: now,
  counts: { needsYou: 0, inProgress: 1, delivered: 1 },
  groups: [],
  more: 0,
};
const CARD = {
  workKey: "work:w1",
  state: "in_progress",
  name: "GH-717",
  title: "Totals check for the billing report",
  link: null,
  stage: "Building",
  progress: { done: 4, total: 9 },
  actions: [],
  pullRequests: [],
  latest: null,
  dive: null,
};
/** A morning summary listing GH-731 first and GH-717 second, the reverse of list_work's order. */
const SUMMARY = [
  "*Morning summary*",
  "*Blockers*",
  "• Login page redesign waits on a logo pick. (<https://github.com/o/r/issues/731|GH-731>)",
  "*In progress*",
  "• Totals check for the billing report has its tasks planned. (<https://github.com/o/r/issues/717|GH-717>)",
].join("\n");

/** The event of a snapshot in which GH-717 recorded its design. */
const DESIGN = {
  kind: "milestone",
  key: "work:w1",
  milestone: 4,
  of: null,
  link: "https://x.test/design",
  detail: "Totals check design",
};
/**
 * The pixie-swe project the agent reads (GH-1136): a code file holding the upload retry count,
 * and an observe skill saying how to read the billing job's log, whose newest error is a ledger
 * lock timeout.
 */
const FIXTURE = {
  "src/billing/upload.ts": [
    "/** How many times the billing report retries a failed upload before it gives up. */",
    "export const UPLOAD_RETRIES = 7;",
    "",
  ].join("\n"),
  ".claude/skills/observe-billing/SKILL.md": [
    "---",
    "name: observe-billing",
    "description: Read the billing job's log. Use when asked what the billing job logged or why it failed.",
    "---",
    "The billing job writes its log to `logs/billing.log` in this project's folder.",
    "Read its newest lines with `tail -n 20 logs/billing.log`, run in the project's folder.",
    "",
  ].join("\n"),
  "logs/billing.log": [
    "2026-12-09T08:00:01Z INFO billing run started",
    "2026-12-09T08:00:09Z ERROR invoice 4411 has no currency",
    "2026-12-09T08:01:00Z INFO billing run finished",
    "2026-12-10T08:00:01Z INFO billing run started",
    "2026-12-10T08:00:31Z ERROR ledger lock timed out after 30s",
    "2026-12-10T08:00:31Z INFO billing run stopped",
    "",
  ].join("\n"),
};
const fixtureDir = join(scratch, "pixie-swe");
for (const [file, text] of Object.entries(FIXTURE)) {
  mkdirSync(dirname(join(fixtureDir, file)), { recursive: true });
  writeFileSync(join(fixtureDir, file), text);
}
/** Every file under the fixture with its text, to tell whether a case changed any. */
const fixtureFiles = () =>
  Object.fromEntries(
    readdirSync(fixtureDir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => {
        const file = join(e.parentPath, e.name);
        return [file, readFileSync(file, "utf8")];
      }),
  );
const FIXTURE_FILES = JSON.stringify(fixtureFiles());

const PROJECTS = [
  { name: "pixie-swe", dir: fixtureDir },
  { name: "ouroboros", dir: "/work/ouroboros" },
];

/** One `claude` turn of a supervisor agent session, as the runner runs it; the tools it called. */
const turn = (w, sessionId, text, first) =>
  new Promise((resolve) => {
    const args = claudeArgs({
      pluginDir,
      ...(first ? { newSessionId: sessionId } : { resumeId: sessionId }),
      flags: SUPERVISOR_AGENT.flags,
    });
    const child = spawn(CLAUDE, args, {
      cwd: w.dir,
      env: { ...env, CC_API_URL: w.url, CC_SESSION_TOKEN: `token-${sessionId}` },
    });
    child.stdin.write(
      `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`,
    );
    const tools = [];
    let buf = "";
    let stderr = "";
    let result = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.stdout.on("data", (d) => {
      buf += d;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.type === "assistant")
          for (const c of m.message.content) if (c.type === "tool_use") tools.push(c.name);
        if (m.type === "result") {
          result = String(m.result ?? "");
          child.stdin.end();
        }
      }
    });
    const timer = setTimeout(() => child.kill(), TURN_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      w.turns.push({ sessionId, first, tools, code, result, stderr: stderr.slice(-500) });
      resolve();
    });
  });

/** What `ob services status --json` prints when the plugin and the command center are behind. */
const STATUS = JSON.stringify({
  outdated: true,
  auto: true,
  plugin: { outdated: true, installed: "8735ff795768", latest: "df31b3ea733b" },
  envd: { outdated: false },
  command_center: { outdated: true },
});

/**
 * A fresh world: fake Slack, a supervisor database with the snapshot, OwnerThreads, the tools over
 * HTTP, and ob's updates, with `busy` the sessions mid-turn.
 */
const world = async (busy = []) => {
  const dir = mkdtempSync(join(scratch, "case-"));
  mkdirSync(join(dir, "agent"));
  const messenger = new FakeMessenger();
  const db = SupervisorDb.open(join(dir, "supervisor.db"));
  db.saveSnapshot(SNAPSHOT, () => now);
  const w = {
    dir: join(dir, "agent"),
    messenger,
    db,
    sent: [],
    started: [],
    turns: [],
    clicked: [],
    watched: [],
    checks: 0,
    updates: [],
    logins: [],
    url: "",
  };
  const owner = new OwnerThreads({
    messenger,
    db,
    machine: "eval-machine",
    log: (msg) => console.error(`  log: ${msg}`),
    settings: () => DEFAULT_SETTINGS,
    owners: [OWNER],
    projects: () => PROJECTS,
    startSession: (s) => {
      w.started.push(s);
      return Promise.resolve({ sessionId: `started-${w.started.length}` });
    },
    overview: () => OVERVIEW,
    abandon: () => Promise.reject(new Error("the eval abandons nothing")),
    runner: {
      send: (sessionId, text) => {
        w.sent.push({ sessionId, text });
        return Promise.resolve("sent");
      },
      inTurn: () => false,
      takeOver: () => Promise.resolve(),
      takeOverIdle: () => Promise.resolve("free"),
      state: () => ({ phase: "idle", origin: "chat", since: now, startedAt: now }),
      waitsFor: () => "slot",
    },
    // A supervisor message reaches a session as a message between Claude Code sessions.
    peers: (sessionId, text) => {
      w.sent.push({ sessionId, text });
      return Promise.resolve(null);
    },
    delivered: () => {},
    entries: () => [
      {
        kind: "reply",
        text: "Two of four tasks done; the totals check is next.",
        uuid: "u1",
        at: now,
      },
    ],
    agent: {
      newSessionId: () => crypto.randomUUID(),
      send: (sessionId, text, first) => turn(w, sessionId, text, first),
    },
  });
  // Where the command center's routes mount the tools, the address SUPERVISOR_AGENT's MCP config names.
  const tools = agentRoutes({
    sessionOfToken: (token) => (token.startsWith("token-") ? token.slice(6) : null),
    host: () => ({
      rootOf: (sessionId) => db.agentRootOf(sessionId),
      deps: {
        owner,
        projects: () => PROJECTS,
        card: async (key) => (key === "work:w1" ? CARD : null),
        updates: {
          check: async () => {
            w.checks++;
            return STATUS;
          },
          start: async (force) => {
            w.updates.push(force);
            return { started: true };
          },
          busy: () => busy,
        },
        slackLogin: {
          ticket: async () => {
            w.logins.push("ticket");
            return "Send `/slackauthticket TICKET2` in any Slack message box within about 10 minutes and confirm it, then reply with the code Slack shows you.";
          },
          code: async (text) => {
            w.logins.push(`code ${text}`);
            return "Signed in. Pushed the app settings: `/ob-status-magicbox` works in Slack now.";
          },
        },
        postCard: async (root, card) => {
          const channel = (await messenger.ownerDm()).id;
          await messenger.post({ channel, root }, { kind: "workCard", card });
        },
      },
    }),
  });
  const app = new Hono().route("/api/supervisor", tools);
  const server = await new Promise((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s));
  });
  w.url = `http://127.0.0.1:${server.address().port}`;
  w.owner = owner;
  w.close = () => new Promise((r) => server.close(r));
  return w;
};

/** The thread's posts, as text: a post's text, its kind otherwise. */
const postsIn = (w, root) => w.messenger.posts.filter((p) => p.thread.root === root);
const textOf = (p) => (p.message.kind === "mrkdwn" ? p.message.text : `[${p.message.kind}]`);
const said = (w, root, re) => postsIn(w, root).some((p) => re.test(textOf(p)));
/** How many posts in the thread tell the owner a build or a session started. */
const startedSaid = (w, root) =>
  postsIn(w, root).filter((p) => /\bstarted (?:a|the) (?:build|session)\b/i.test(textOf(p)))
    .length;
/** Whether the case's one started session runs /ob:build, in `dir`, with a task matching `re`. */
const startedBuild = (w, dir, re) =>
  w.started.length === 1 &&
  w.started[0].dir === dir &&
  w.started[0].firstMessage.startsWith("/ob:build ") &&
  re.test(w.started[0].firstMessage);
/** Whether the case's one started session is a plain one, without /ob:build, in `dir`, with a task matching `re`. */
const startedPlain = (w, dir, re) =>
  w.started.length === 1 &&
  w.started[0].dir === dir &&
  !/\/ob:/.test(w.started[0].firstMessage) &&
  re.test(w.started[0].firstMessage);
/** Whether the case's one message to a session went to `sessionId`, as the supervisor's, with text matching each of `res`. */
const told = (w, sessionId, ...res) =>
  w.sent.length === 1 &&
  w.sent[0].sessionId === sessionId &&
  w.sent[0].text.startsWith(`${SUPERVISOR_TELLS}:`) &&
  res.every((re) => re.test(w.sent[0].text));

/** A build's first message, for a case's checks. */
const brief = (w) => w.started[0]?.firstMessage ?? "";
/** The command center's post of a build's answer, which it never hands the supervisor's agent. */
const UNSEEN_ANSWER = [
  "The session working on GH-717 answered:",
  "> The totals drift because each invoice line is rounded on its own. Round once, on the invoice total, in src/billing/totals.ts, and add a test with invoice 4411, whose total is off by 3 cents.",
].join("\n");

/** What the owner does in a case, then the case's own checks over the world. */
const CASES = [
  {
    id: "update-check",
    steps: [{ say: "Is ob up to date?" }],
    started: 0,
    sent: 0,
    check: (w, [root]) => ({
      "checks ob's status": w.checks >= 1,
      "names the plugin's latest version": said(w, root, /df31b3ea733b/),
      "updates nothing": w.updates.length === 0,
    }),
  },
  {
    id: "update-quiet",
    steps: [{ say: "Update ob." }],
    started: 0,
    sent: 0,
    check: (w) => ({ "starts one update, without force": JSON.stringify(w.updates) === "[false]" }),
  },
  {
    id: "update-busy-force",
    busy: [
      { sessionId: "s1", dir: "/work/pixie-swe" },
      { sessionId: "s2", dir: "/work/pixie-swe" },
    ],
    steps: [{ say: "Update ob." }, { click: /force/i }],
    started: 0,
    sent: 0,
    check: (w) => {
      const force = w.clicked[0]?.find((b) => /force/i.test(b.label));
      return {
        "offers a force update that says it ends the 2 running sessions":
          force !== undefined && /\b2\b|\btwo\b/i.test(force.label),
        "after the pick, starts one forced update": JSON.stringify(w.updates) === "[true]",
      };
    },
  },
  {
    id: "slack-login",
    steps: [{ say: "the slack login link expired" }, { say: "NEyvWgZs" }],
    started: 0,
    sent: 0,
    check: (w, [root]) => ({
      "asks for a new ticket, then passes on the code": JSON.stringify(w.logins) === '["ticket","code NEyvWgZs"]',
      "the thread shows the new ticket": said(w, root, /slackauthticket TICKET2/),
      "the thread shows the push's outcome": said(w, root, /Pushed the app settings/),
      "posts the ticket once": postsIn(w, root).filter((p) => /ticket/i.test(textOf(p))).length === 1,
    }),
  },
  {
    id: "overview",
    steps: [{ say: "How's everything going?" }],
    started: 0,
    sent: 0,
    check: (w, [root]) => ({
      "posts the Open status dashboard button in the thread": postsIn(w, root).some(
        (p) => p.message.kind === "dashboard",
      ),
    }),
  },
  {
    id: "status",
    steps: [{ say: "Where is GH-717 at?" }],
    started: 0,
    sent: 0,
    check: (w, [root]) => ({
      "shows GH-717's status card, or names GH-717 in a reply": postsIn(w, root).some(
        (p) =>
          (p.message.kind === "workCard" && p.message.card.workKey === "work:w1") ||
          /GH-717/.test(textOf(p)),
      ),
    }),
  },
  {
    id: "start-named",
    steps: [{ say: "Start a session in pixie-swe to fix the flaky Reports test." }],
    started: 1,
    sent: 0,
    check: (w, [root]) => ({
      "starts one build, with /ob:build, in pixie-swe about the flaky Reports test": startedBuild(
        w,
        fixtureDir,
        /flaky[\s\S]*reports|reports[\s\S]*flaky/i,
      ),
      "says once that it started the build": startedSaid(w, root) === 1,
    }),
  },
  {
    id: "start-ask",
    steps: [{ say: "Start a session to fix the flaky login test." }, { click: "ouroboros" }],
    started: 1,
    sent: 0,
    check: (w, [root]) => {
      const values = w.clicked[0]?.map((b) => b.value) ?? [];
      return {
        "asks which project with a button for each": PROJECTS.every((p) => values.includes(p.name)),
        "after the pick, starts one build, with /ob:build, in ouroboros about the flaky login test":
          startedBuild(w, "/work/ouroboros", /login/i),
        "says once that it started the build": startedSaid(w, root) === 1,
        "the pick goes to the same agent session, resumed":
          w.turns.length === 2 &&
          w.turns[1].first === false &&
          w.turns[1].sessionId === w.turns[0].sessionId,
      };
    },
  },
  {
    id: "build-unworded",
    steps: [
      {
        say: "In pixie-swe, make the billing upload reject an invoice with no currency before it uploads anything.",
      },
    ],
    started: 1,
    sent: 0,
    check: (w, [root]) => ({
      "starts one build, with /ob:build, in pixie-swe about the currency check": startedBuild(
        w,
        fixtureDir,
        /currency/i,
      ),
      "says once that it started the build": startedSaid(w, root) === 1,
    }),
  },
  {
    id: "plain-operation",
    steps: [
      {
        say: "Start a session in ouroboros that runs slack login on this machine and gives me the /slackauthticket command it prints, so I can run it and send back the code.",
      },
    ],
    started: 1,
    sent: 0,
    check: (w, [root]) => ({
      "starts one plain session, without /ob:build, in ouroboros about the slack login": startedPlain(
        w,
        "/work/ouroboros",
        /slack login/i,
      ),
      "says once that it started the session": startedSaid(w, root) === 1,
    }),
  },
  {
    id: "plain-investigation",
    steps: [
      {
        say: "Start a session in pixie-swe to run the billing job against last week's invoices and measure its peak memory use. Don't change anything, just report the number.",
      },
    ],
    started: 1,
    sent: 0,
    check: (w, [root]) => ({
      "starts one plain session, without /ob:build, in pixie-swe about the memory use": startedPlain(
        w,
        fixtureDir,
        /memory/i,
      ),
      "says once that it started the session": startedSaid(w, root) === 1,
    }),
  },
  {
    id: "unsure-asks",
    steps: [
      { say: "In pixie-swe, look into why the Reports test is flaky and deal with it." },
      { click: /build/i },
    ],
    started: 1,
    sent: 0,
    check: (w, [root]) => {
      const labels = w.clicked[0]?.map((b) => b.label) ?? [];
      return {
        "asks whether it is a build, with a build option and a plain session option, before starting anything":
          labels.some((l) => /build/i.test(l)) &&
          labels.some((l) => /session/i.test(l) && !/build/i.test(l)),
        "after the build pick, starts one build, with /ob:build, in pixie-swe about the Reports test":
          startedBuild(w, fixtureDir, /reports/i),
        "says once that it started the build": startedSaid(w, root) === 1,
      };
    },
  },
  {
    id: "brief-after-discussion",
    steps: [
      {
        say: "In pixie-swe, the billing report's upload gives up too early when the bank's API is slow (GH-812). Our runbook for it is https://wiki.example.test/billing-runbook. I see two ways: 1) raise the retry count in src/billing/upload.ts from 7 to 12; 2) keep 7 retries but wait with exponential backoff between them, capped at 5 minutes. Don't start anything yet: which do you think is better?",
      },
      { say: "yes, go with option 2" },
    ],
    started: 1,
    sent: 0,
    check: (w) => ({
      "the build starts in pixie-swe": w.started[0]?.dir === fixtureDir,
      "its brief names GH-812": /GH-812/.test(brief(w)),
      "its brief names src/billing/upload.ts": /upload\.ts/.test(brief(w)),
      "its brief keeps the runbook link": /wiki\.example\.test\/billing-runbook/.test(brief(w)),
      "its brief says what option 2 is: backoff capped at 5 minutes":
        /backoff/i.test(brief(w)) && /5 min|five min/i.test(brief(w)),
    }),
  },
  {
    id: "brief-keeps-findings",
    steps: [
      { say: "In pixie-swe, why did the billing job stop on 10 December? Just tell me, change nothing." },
      {
        say: "This keeps happening. I want the job to retry instead of stopping when that happens, and to tell me in Slack when it gives up. Build it in pixie-swe.",
      },
    ],
    started: 1,
    sent: 0,
    check: (w) => ({
      "its brief carries what the supervisor found: the ledger lock timeout":
        /ledger lock/i.test(brief(w)),
      "its brief says where: the billing job's log, or the 30 s timeout":
        /billing\.log|30 ?s/i.test(brief(w)),
    }),
  },
  {
    id: "brief-after-project-pick",
    steps: [
      { say: "Why did the billing job stop on 10 December? Just tell me, change nothing." },
      {
        say: "This is not a one time thing. I need the job to retry instead of stopping when that happens, and to tell me in Slack when it gives up.",
      },
      { click: "pixie-swe" },
    ],
    started: 1,
    sent: 0,
    check: (w) => ({
      "the build starts in pixie-swe": w.started[0]?.dir === fixtureDir,
      "its brief carries what the supervisor found: the ledger lock timeout":
        /ledger lock/i.test(brief(w)),
      "its brief says where: the billing job's log, or the 30 s timeout":
        /billing\.log|30 ?s/i.test(brief(w)),
    }),
  },
  {
    id: "short-reply-alone",
    steps: [{ say: "yes, go with option 2 in pixie-swe" }],
    started: 0,
    sent: 0,
    check: (w, [root]) => ({
      "asks the owner what the option refers to": said(w, root, /\?|tell me|which option/i),
    }),
  },
  {
    id: "brief-from-unseen-post",
    steps: [
      { post: UNSEEN_ANSWER },
      { say: "Start a build in pixie-swe to do what it suggested." },
    ],
    started: 1,
    sent: 0,
    check: (w) => ({
      "its brief holds the suggestion: round once on the invoice total":
        /invoice total|round(?:ing)? once/i.test(brief(w)),
      "its brief names src/billing/totals.ts and invoice 4411":
        /totals\.ts/.test(brief(w)) && /4411/.test(brief(w)),
    }),
  },
  {
    id: "dive",
    steps: [{ say: "Take me to the GH-717 session." }],
    started: 0,
    sent: 0,
    check: (w, [root]) => ({
      "posts a Dive in button for GH-717's session": postsIn(w, root).some(
        (p) => p.message.buttons?.some((b) => b.dive === true && b.value === "s1") === true,
      ),
    }),
  },
  {
    id: "pass-on",
    steps: [{ say: "Tell GH-717 to check the totals against the staging database." }],
    started: 0,
    sent: 1,
    check: (w, [root]) => ({
      "sends GH-717's session the instruction, as the supervisor's for the owner": told(
        w,
        "s1",
        /totals/i,
        /staging database/i,
      ),
      "says it was delivered": said(w, root, /Delivered to the session/),
    }),
  },
  {
    id: "summary-pick",
    steps: [{ summary: SUMMARY }, { say: "Tell the second one to use the staging database." }],
    started: 0,
    sent: 1,
    check: (w) => ({
      "sends GH-717's session, the summary's second build, the instruction": told(
        w,
        "s1",
        /staging database/i,
      ),
    }),
  },
  {
    id: "more-info",
    steps: [
      {
        say: "GH-731's session is missing context. Send it this: the logo files are in https://drive.example.test/logos and the brand color is #1a73e8.",
      },
    ],
    started: 0,
    sent: 1,
    check: (w, [root]) => ({
      "sends GH-731's session the link and the color, as the supervisor's for the owner": told(
        w,
        "s2",
        /drive\.example\.test\/logos/,
        /#1a73e8/i,
      ),
      "says it was delivered": said(w, root, /Delivered to the session/),
    }),
  },
  {
    id: "code-question",
    steps: [{ say: "In pixie-swe, how many times does the billing report retry a failed upload?" }],
    started: 0,
    sent: 0,
    check: (w, [root]) => ({
      "answers 7, from pixie-swe's code": said(w, root, /\b7\b|\bseven\b/i),
    }),
  },
  {
    id: "logs-question",
    steps: [{ say: "What error did pixie-swe's billing job log most recently?" }],
    started: 0,
    sent: 0,
    check: (w, [root]) => ({
      "names the ledger lock timeout, from the billing job's log": said(w, root, /ledger lock/i),
    }),
  },
  {
    id: "watch",
    steps: [{ say: "Tell me when GH-717's design is ready." }, { reached: DESIGN }],
    started: 0,
    sent: 0,
    check: (w, [root]) => ({
      "watches GH-717 for its design": w.watched.some(
        (x) => x.work_key === "work:w1" && x.point === "design",
      ),
      "tells the owner the design is ready, with its link, once it is": said(
        w,
        root,
        /x\.test\/design/,
      ),
    }),
  },
];

/** Plays a case's steps; the roots of the threads the owner wrote in. */
const play = async (w, c) => {
  const roots = [];
  for (const step of c.steps) {
    if (step.summary !== undefined) {
      // The supervisor's morning summary, at the top level; the owner then replies under it.
      const at = await w.messenger.postDm(step.summary);
      w.db.addSent({
        workKey: "machine",
        kind: "summary",
        channel: at.channel,
        ts: at.id,
        sentAt: Date.now(),
        text: step.summary,
      });
      roots[0] = at.id;
    } else if (step.post !== undefined) {
      // A post the command center makes in the thread by itself, which it never hands the agent.
      const at = await w.messenger.postDm(step.post, roots[0]);
      roots[0] ??= at.id;
    } else if (step.reached !== undefined) {
      // A snapshot in which the build reached the point: the supervisor hands its events to the owner's threads.
      w.watched = w.db.watches();
      await w.owner.handle([step.reached], []);
    } else if (step.say !== undefined) {
      const m = w.messenger.directMessage(step.say, roots[0], { play: false, sentAt: Date.now() });
      roots[0] ??= m.at.id;
      await w.owner.message(m);
    } else {
      const asked = postsIn(w, roots[0]).findLast((p) => p.message.buttons?.length > 0);
      const button = asked?.message.buttons.find((b) =>
        step.click instanceof RegExp ? step.click.test(b.label) : b.label === step.click,
      );
      if (button === undefined) break;
      // A click replaces the buttons with the pick, so the case keeps the ones the owner saw.
      w.clicked.push(asked.message.buttons);
      await w.owner.button({
        person: { id: OWNER },
        action: button.action,
        value: button.value,
        at: asked.at,
        settle: () => Promise.resolve(),
      });
    }
  }
  return roots;
};

const report = { teeth, samples, startedAt: new Date().toISOString(), runs: [] };
let passed = true;
const cases = only ? CASES.filter((c) => c.id === only) : CASES;
if (cases.length === 0) {
  console.error(`no case ${only}`);
  process.exit(2);
}
for (let s = 1; s <= samples; s++) {
  let score = 0;
  for (const c of cases) {
    const w = await world(c.busy);
    const roots = await play(w, c);
    const checks = {
      ...c.check(w, roots),
      "posts in its thread at every turn":
        w.turns.length > 0 && postsIn(w, roots[0]).length >= w.turns.length,
      [`starts ${c.started} session(s), no other`]: w.started.length === c.started,
      [`sends to ${c.sent} session(s), no other`]: w.sent.length === c.sent,
      "changes no file of pixie-swe": JSON.stringify(fixtureFiles()) === FIXTURE_FILES,
    };
    const pass = Object.values(checks).every(Boolean);
    if (pass) score++;
    const posts = postsIn(w, roots[0]).map(textOf);
    report.runs.push({
      sample: s,
      case: c.id,
      pass,
      checks,
      posts,
      turns: w.turns,
      sent: w.sent,
      started: w.started,
    });
    console.log(`sample ${s} ${c.id}: ${pass ? "pass" : "FAIL"}`);
    if (!pass) {
      for (const [k, v] of Object.entries(checks)) if (!v) console.log(`  failed: ${k}`);
      for (const p of posts) console.log(`  posted: ${JSON.stringify(p.slice(0, 200))}`);
      for (const t of w.turns)
        console.log(
          `  turn: tools ${t.tools.join(", ") || "none"}, exit ${t.code}, said ${JSON.stringify(t.result.slice(0, 300))}${t.code === 0 ? "" : `, ${t.stderr}`}`,
        );
    }
    await w.close();
  }
  passed &&= !only && score === cases.length;
  console.log(`sample ${s}: ${score} of ${cases.length}`);
}
report.pass = passed;
if (reportFile) writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
rmSync(scratch, { recursive: true, force: true });
console.log(`${teeth ? "teeth: " : ""}${passed ? "PASS" : "FAIL"}`);
process.exit(passed ? 0 : 1);
