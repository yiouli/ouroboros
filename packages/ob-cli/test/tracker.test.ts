import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { getWork, main, SCHEMA_VERSION } from "../src/index.js";
import { run as runCli } from "../src/cli.js";
import { ticketNumber, type TicketAdapter } from "../src/tracker/index.js";
import { GitHubAdapter } from "../src/tracker/github.js";
import { abandonWork, addPr, block, setRequirements, setStage, startWork, unblock } from "../src/work.js";
import { callTool } from "../src/work-mcp.js";
import { profileDirWith } from "./helpers.js";

// Every test runs against the fake gh in fixtures/fake-gh, put first on PATH; none reaches GitHub.
const FAKE_GH = join(import.meta.dirname, "fixtures/fake-gh");
const ISSUE_URL = "https://github.com/acme/shop/issues/717";
const PR_URL = (n: number) => `https://github.com/acme/shop/pull/${n}`;

interface FakeState {
  repo: string;
  labels: string[];
  issues: Record<string, { title: string; url: string; state: string; updatedAt: string; labels: string[]; comments: { body: string; createdAt: string }[]; stateReason?: string | null; closedBy?: number[] }>;
  prs: Record<string, Record<string, unknown>>;
  calls?: string[][];
}

const saved: Record<string, string | undefined> = {};
const ENV = ["PATH", "OB_STATE_HOME", "OB_PROFILE_DIR", "FAKE_GH_STATE", "FAKE_GH_FAIL", "CLAUDE_CODE_SESSION_ID"];
let stateFile = "";

const profile = (tracker: string) => profileDirWith({ "profile.yaml": `schema_version: ${SCHEMA_VERSION}\nproject:\n  repo: acme/shop\n${tracker}` });
const GITHUB = "tickets:\n  adapter: builtin:github\n";

function fake(over: Partial<FakeState> = {}): void {
  const s: FakeState = {
    repo: "acme/shop",
    labels: ["bug"],
    issues: { 717: { title: "Supervisor", url: ISSUE_URL, state: "OPEN", updatedAt: "2026-11-20T10:00:00Z", labels: ["bug"], comments: [] } },
    prs: {},
    ...over,
  };
  writeFileSync(stateFile, JSON.stringify(s));
}
const gh = (): FakeState => JSON.parse(readFileSync(stateFile, "utf8")) as FakeState;
const labels = () => gh().issues[717]!.labels;

function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (x) => out.push(x), err: (x) => err.push(x) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
async function cliAsync(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: (x) => out.push(x), err: (x) => err.push(x) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
beforeEach(() => {
  for (const k of ENV) saved[k] = process.env[k];
  delete process.env.FAKE_GH_FAIL;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  const dir = mkdtempSync(join(tmpdir(), "ob-tracker-"));
  stateFile = join(dir, "gh.json");
  process.env.FAKE_GH_STATE = stateFile;
  process.env.PATH = `${FAKE_GH}${delimiter}${saved.PATH}`;
  process.env.OB_STATE_HOME = join(dir, "state");
  process.env.OB_PROFILE_DIR = profile(GITHUB);
  fake();
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

describe("stages", () => {
  it("turns a ticket, as ob holds it, into its issue number", () => {
    for (const t of ["GH-717", "SHOP-717", "#717", "717"]) expect(ticketNumber(t), t).toBe(717);
    for (const t of ["GH-", "fix-the-cart", "GH-71x"]) expect(() => ticketNumber(t), t).toThrow(/names no GitHub issue/);
  });
});

describe("the GitHub ticket adapter", () => {
  it("implements the ticket adapter signature on the issue, taking ids as ob holds them", () => {
    const a: TicketAdapter = new GitHubAdapter("acme/shop");
    expect(a.describe()).toEqual({ system: "github issues at acme/shop" });
    expect(a.get("#717")).toEqual({ id: "#717", title: "Supervisor", url: ISSUE_URL, state: "open", lastActivityAt: "2026-11-20T10:00:00Z" });
    a.setStage("GH-717", "designing");
    a.setBlocked("717", true);
    expect(labels()).toEqual(["bug", "ob: designing", "ob: blocked"]);
    a.setStage("GH-717", null);
    a.setBlocked("GH-717", false);
    expect(labels()).toEqual(["bug"]);
    a.linkPr("GH-717", PR_URL(51));
    a.linkPr("GH-717", PR_URL(51));
    expect(gh().issues[717]!.comments.map((c) => c.body)).toEqual([`ob linked pull request ${PR_URL(51)} to this issue.\n\n<!-- ob: linked pull request ${PR_URL(51)} -->`]);
  });
});

describe("the ticket sync on a work record write", () => {
  const S = { session: "s1" };
  const issueCalls = () => (gh().calls ?? []).filter((c) => c[0] === "issue" || c[0] === "label");
  const comments = () => gh().issues[717]!.comments.map((c) => c.body);

  it("labels the issue with the build's stage from its start, and moves the label with each stage", () => {
    startWork("GH-717", undefined, undefined, "s1");
    expect(labels()).toEqual(["bug", "ob: understanding"]);
    setStage("designing", S);
    expect(labels()).toEqual(["bug", "ob: designing"]);
    setStage("delivered", S);
    expect(labels()).toEqual(["bug", "ob: delivered"]);
  });

  it("removes the stage label when the owner abandons the build", () => {
    const rec = startWork("GH-717", undefined, undefined, "s1");
    abandonWork(rec.id);
    expect(labels()).toEqual(["bug"]);
  });

  it("marks the issue blocked while any blocker is open", () => {
    startWork("GH-717", undefined, undefined, "s1");
    const b1 = block("Printer access", S);
    const b2 = block("A test account", S);
    expect(labels()).toEqual(["bug", "ob: understanding", "ob: blocked"]);
    unblock(b1.id, S);
    expect(labels()).toContain("ob: blocked");
    unblock(b2.id, S);
    expect(labels()).toEqual(["bug", "ob: understanding"]);
  });

  it("links each pull request the build records, once", () => {
    startWork("GH-717", undefined, undefined, "s1");
    addPr(PR_URL(51), S);
    addPr(PR_URL(51), S);
    expect(comments()).toEqual([`ob linked pull request ${PR_URL(51)} to this issue.\n\n<!-- ob: linked pull request ${PR_URL(51)} -->`]);
  });

  it("calls GitHub only for a write that changes what the issue shows", () => {
    startWork("GH-717", undefined, undefined, "s1");
    const before = issueCalls().length;
    setRequirements("Receipts print totals with two decimals", S);
    setStage("understanding", S);
    expect(issueCalls().length).toBe(before);
  });

  it("syncs nothing for a build with no ticket", () => {
    startWork(undefined, undefined, undefined, "s1");
    setStage("building", S);
    block("Printer access", S);
    expect(issueCalls()).toEqual([]);
  });

  it("syncs nothing when the profile names no ticket adapter", () => {
    process.env.OB_PROFILE_DIR = profile("");
    startWork("GH-717", undefined, undefined, "s1");
    setStage("building", S);
    expect(issueCalls()).toEqual([]);
  });

  it("keeps the write when GitHub fails, and says so in the tool's reply", () => {
    process.env.CLAUDE_CODE_SESSION_ID = "s1";
    process.env.FAKE_GH_FAIL = "HTTP 502";
    const r = callTool("work_start", { ticket: "GH-717" });
    expect(r.isError).toBeUndefined();
    expect(JSON.parse(r.content[0]!.text).ticket).toBe("GH-717");
    expect(r.content[1]?.text).toMatch(/^ob: ticket sync of GH-717 failed: .*HTTP 502/);
    delete process.env.FAKE_GH_FAIL;
    const stage = callTool("work_stage", { stage: "designing" });
    expect(stage.content).toHaveLength(1);
    expect(labels()).toEqual(["bug", "ob: designing"]);
  });
});

describe("ob tracker show", () => {
  it("reads its fake gh's state whole while other calls write it, as show's parallel calls do", async () => {
    fake({ prs: { 51: { number: 51, url: PR_URL(51), state: "OPEN" } } });
    const { execFile } = await import("node:child_process");
    const one = () => new Promise<number>((done) => execFile(join(FAKE_GH, "gh"), ["pr", "view", "51", "--json", "url"], { env: process.env }, (e) => done(e ? 1 : 0)));
    const codes = await Promise.all(Array.from({ length: 24 }, one));
    expect(codes.filter((c) => c !== 0)).toEqual([]);
  });
  it("prints the ticket and its pull requests as a TicketView", async () => {
    fake({
      issues: { 717: { title: "Supervisor", url: ISSUE_URL, state: "OPEN", updatedAt: "2026-11-20T10:00:00Z", labels: ["ob: building"],
        comments: [{ body: "older", createdAt: "2026-11-19T09:00:00Z" }, { body: "newest", createdAt: "2026-11-21T08:30:00Z" }] } },
      prs: {
        51: { number: 51, url: PR_URL(51), state: "OPEN", isDraft: true, reviewDecision: "", updatedAt: "2026-11-21T07:00:00Z",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" }] },
        52: { number: 52, url: PR_URL(52), state: "MERGED", isDraft: false, reviewDecision: "APPROVED", updatedAt: "2026-11-20T07:00:00Z",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "StatusContext", state: "SUCCESS" }] },
        53: { number: 53, url: PR_URL(53), state: "CLOSED", isDraft: false, reviewDecision: "CHANGES_REQUESTED", updatedAt: "2026-11-18T07:00:00Z",
          statusCheckRollup: [{ __typename: "StatusContext", state: "FAILURE" }] },
        54: { number: 54, url: PR_URL(54), state: "OPEN", isDraft: false, reviewDecision: "REVIEW_REQUIRED", updatedAt: "2026-11-18T07:00:00Z", statusCheckRollup: [] },
      },
    });
    const r = await cliAsync("tracker", "show", "GH-717", "--prs", `#51,52,${PR_URL(53)},54`, "--json");
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      id: "GH-717", title: "Supervisor", url: ISSUE_URL, state: "open", lastActivityAt: "2026-11-21T08:30:00Z",
      pullRequests: [
        { url: PR_URL(51), number: 51, state: "open", draft: true, checks: "pending", reviewDecision: null, updatedAt: "2026-11-21T07:00:00Z" },
        { url: PR_URL(52), number: 52, state: "merged", draft: false, checks: "passing", reviewDecision: "approved", updatedAt: "2026-11-20T07:00:00Z" },
        { url: PR_URL(53), number: 53, state: "closed", draft: false, checks: "failing", reviewDecision: "changes_requested", updatedAt: "2026-11-18T07:00:00Z" },
        { url: PR_URL(54), number: 54, state: "open", draft: false, checks: "none", reviewDecision: "review_required", updatedAt: "2026-11-18T07:00:00Z" },
      ],
      closing: { completed: false, prs: [] },
    });
    expect(gh().calls!.every((c) => !(c[0] === "issue" && c[1] !== "view"))).toBe(true);
  });

  it("prints the TicketView JSON byte for byte as the command center's supervisor reads it", async () => {
    fake({
      issues: { 717: { title: "Supervisor", url: ISSUE_URL, state: "CLOSED", updatedAt: "2026-11-20T10:00:00Z", labels: ["ob: done"],
        comments: [{ body: "newest", createdAt: "2026-11-21T08:30:00Z" }] } },
      prs: {
        51: { number: 51, url: PR_URL(51), state: "OPEN", isDraft: true, reviewDecision: "", updatedAt: "2026-11-21T07:00:00Z",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }, { __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" }] },
        52: { number: 52, url: PR_URL(52), state: "MERGED", isDraft: false, reviewDecision: "APPROVED", updatedAt: "2026-11-20T07:00:00Z",
          statusCheckRollup: [{ __typename: "StatusContext", state: "SUCCESS" }] },
      },
    });
    const r = await cliAsync("tracker", "show", "GH-717", "--prs", `#51,${PR_URL(52)}`, "--json");
    expect(r.code, r.err).toBe(0);
    // The fixture is the output of ob before the ticket adapter signature, so the supervisor's parse never changes.
    expect(r.out + "\n").toBe(readFileSync(join(import.meta.dirname, "fixtures/tracker-show.json"), "utf8"));
  });

  it("prints how the ticket was closed: completed or not, and the pull requests that closed it (GH-1040)", async () => {
    const merged = { number: 52, url: PR_URL(52), state: "MERGED", mergedAt: "2026-12-02T18:51:13Z" };
    const open = { number: 53, url: PR_URL(53), state: "OPEN", mergedAt: null };
    const closing = async (state: string, stateReason: string | null, closedBy: number[]) => {
      fake({ issues: { 717: { title: "Supervisor", url: ISSUE_URL, state, stateReason, closedBy, updatedAt: "2026-11-20T10:00:00Z", labels: [], comments: [] } }, prs: { 52: merged, 53: open } });
      const r = await cliAsync("tracker", "show", "GH-717", "--json");
      expect(r.code, r.err).toBe(0);
      return (JSON.parse(r.out) as { closing: unknown }).closing;
    };
    expect(await closing("CLOSED", "COMPLETED", [52])).toEqual({ completed: true, prs: [{ url: PR_URL(52), state: "merged", mergedAt: "2026-12-02T18:51:13Z" }] });
    expect(await closing("CLOSED", "NOT_PLANNED", [52])).toMatchObject({ completed: false });
    expect(await closing("OPEN", null, [53])).toEqual({ completed: false, prs: [{ url: PR_URL(53), state: "open", mergedAt: null }] });
  });

  it("prints a ticket with no pull requests, and takes the issue's update time when it is the latest", async () => {
    const r = await cliAsync("tracker", "show", "GH-717", "--json");
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ id: "GH-717", state: "open", lastActivityAt: "2026-11-20T10:00:00Z", pullRequests: [] });
  });

  it("exits 2 when the profile names no ticket adapter, or one ob does not run yet", async () => {
    process.env.OB_PROFILE_DIR = profile("");
    expect((await cliAsync("tracker", "show", "GH-717", "--json")).code).toBe(2);
    process.env.OB_PROFILE_DIR = profile("tickets:\n  adapter: node tools/linear.mjs\n");
    const r = await cliAsync("tracker", "show", "ENG-1", "--json");
    expect(r.code).toBe(2);
    expect(r.err).toContain("linear");
  });

  it("exits 1 naming the state when gh prints a pull request state it does not know", async () => {
    fake({ prs: { 51: { number: 51, url: PR_URL(51), state: "LOCKED", isDraft: false, reviewDecision: "", updatedAt: "2026-11-21T07:00:00Z", statusCheckRollup: [] } } });
    const r = await cliAsync("tracker", "show", "GH-717", "--prs", "#51", "--json");
    expect(r.code).toBe(1);
    expect(r.err).toContain("LOCKED");
  });

  it("exits 1 with gh's reason when the ticket can't be read", async () => {
    const r = await cliAsync("tracker", "show", "GH-9", "--json");
    expect(r.code).toBe(1);
    expect(r.err).toContain("Could not resolve to an issue");
  });
});

describe("ob tracker prs", () => {
  it("prints each pull request from GitHub with no ticket, even when the profile names no ticket adapter", async () => {
    process.env.OB_PROFILE_DIR = profile("");
    fake({ prs: {
      51: { number: 51, url: PR_URL(51), state: "OPEN", isDraft: false, reviewDecision: "APPROVED", updatedAt: "2026-11-21T07:00:00Z", statusCheckRollup: [] },
      52: { number: 52, url: PR_URL(52), state: "MERGED", isDraft: false, reviewDecision: "", updatedAt: "2026-11-20T07:00:00Z", statusCheckRollup: [{ __typename: "StatusContext", state: "SUCCESS" }] },
    } });
    const r = await cliAsync("tracker", "prs", `${PR_URL(51)},#52`, "--json");
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toEqual([
      { url: PR_URL(51), number: 51, state: "open", draft: false, checks: "none", reviewDecision: "approved", updatedAt: "2026-11-21T07:00:00Z" },
      { url: PR_URL(52), number: 52, state: "merged", draft: false, checks: "passing", reviewDecision: null, updatedAt: "2026-11-20T07:00:00Z" },
    ]);
  });

  it("exits 64 with no pull requests, and 1 with gh's reason when one can't be read", async () => {
    expect((await cliAsync("tracker", "prs", "--json")).code).toBe(64);
    fake({ prs: {} });
    expect((await cliAsync("tracker", "prs", "#99", "--json")).code).toBe(1);
  });
});

