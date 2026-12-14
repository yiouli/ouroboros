import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { signedOutDm, worksAgainMessage } from "../../../lib/signed-out/signedOut.ts";
import { MISSED_TURN, PROBE_MS, SignIn, type SignInDeps } from "./SignIn.ts";
import { SupervisorDb } from "./SupervisorDb.ts";

const open: SupervisorDb[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

const setup = (over: Partial<SignInDeps> = {}) => {
  const db = SupervisorDb.open(join(mkdtempSync(join(tmpdir(), "signin-")), "supervisor.db"));
  open.push(db);
  const posted: string[] = [];
  const resent: { sessionId: string; text: string }[] = [];
  const stoppedTurns: string[] = [];
  let now = 1_000_000;
  const deps: SignInDeps = {
    db,
    machine: "alienware",
    postDm: (text) => {
      posted.push(text);
      return Promise.resolve({ channel: "D1", id: String(posted.length) });
    },
    resend: (sessionId, text, stopTurn) => {
      resent.push({ sessionId, text });
      if (stopTurn) stoppedTurns.push(sessionId);
      return Promise.resolve();
    },
    probe: () => Promise.resolve(false),
    log: () => {},
    now: () => now,
    ...over,
  };
  return {
    db,
    deps,
    posted,
    resent,
    stoppedTurns,
    signIn: new SignIn(deps),
    tick: (ms: number) => (now += ms),
  };
};

describe("SignIn", () => {
  it("tells the owner once per lapse, however many calls fail", async () => {
    const { signIn, posted } = setup();
    await signIn.failed("s1");
    await signIn.failed("s1");
    await signIn.failed();
    await signIn.failed("s2");
    expect(posted).toEqual([signedOutDm("alienware")]);
  });

  it("sends nothing new after a restart while still signed out", async () => {
    const { deps, posted } = setup();
    await new SignIn(deps).failed("s1");
    await new SignIn(deps).failed("s2");
    expect(posted).toHaveLength(1);
  });

  it("says nothing when a call works and nothing had failed", async () => {
    const { signIn, posted, resent } = setup();
    await signIn.worked();
    expect(posted).toEqual([]);
    expect(resent).toEqual([]);
  });

  it("once it works again, passes each session that missed a message on once, and says what went out late", async () => {
    const { signIn, posted, resent, db } = setup();
    db.addOutbox("summary_sdlc", "{}", 5_000_000);
    await signIn.failed("s1");
    await signIn.failed("s1");
    await signIn.failed("s2");
    await signIn.worked();
    await signIn.worked();
    expect(resent).toEqual([
      { sessionId: "s1", text: MISSED_TURN },
      { sessionId: "s2", text: MISSED_TURN },
    ]);
    expect(posted).toEqual([
      signedOutDm("alienware"),
      worksAgainMessage("alienware", { summary: true, sessions: 2 }),
    ]);
  });

  it("leaves out the session whose own call worked, which needs no word of what it missed", async () => {
    const { signIn, posted, resent } = setup();
    await signIn.failed("s1");
    await signIn.failed("s2");
    await signIn.worked("s1");
    expect(resent).toEqual([{ sessionId: "s2", text: MISSED_TURN }]);
    expect(posted.at(-1)).toBe(worksAgainMessage("alienware", { summary: false, sessions: 1 }));
    await signIn.failed();
    await signIn.worked();
    expect(resent).toHaveLength(1);
  });

  it("lets the waiting morning summary go out at once", async () => {
    const { signIn, db } = setup();
    db.addOutbox("summary_sdlc", "{}", 5_000_000);
    await signIn.failed();
    await signIn.worked();
    expect(db.outbox("summary_sdlc")[0]?.due_at).toBe(1_000_000);
  });

  it("keeps the sessions that missed a message across a restart", async () => {
    const { deps, resent } = setup();
    await new SignIn(deps).failed("s1");
    await new SignIn(deps).worked();
    expect(resent).toEqual([{ sessionId: "s1", text: MISSED_TURN }]);
  });

  it("tells the owner again on the next lapse", async () => {
    const { signIn, posted } = setup();
    await signIn.failed();
    await signIn.worked();
    await signIn.failed();
    expect(posted.filter((t) => t === signedOutDm("alienware"))).toHaveLength(2);
  });

  it("starts a session afresh, with no new lapse, when its process started before Claude Code worked again", async () => {
    const { signIn, posted, resent, stoppedTurns, tick } = setup();
    const startedAt = 1_000_000;
    await signIn.failed("s1", startedAt);
    tick(1_000);
    await signIn.worked("s2");
    await signIn.failed("s1", startedAt);
    expect(posted).toEqual([
      signedOutDm("alienware"),
      worksAgainMessage("alienware", { summary: false, sessions: 1 }),
    ]);
    expect(resent).toEqual([
      { sessionId: "s1", text: MISSED_TURN },
      { sessionId: "s1", text: MISSED_TURN },
    ]);
    expect(stoppedTurns).toEqual(["s1"]);
    await signIn.failed("s3", startedAt + 2_000);
    expect(posted.at(-1)).toBe(signedOutDm("alienware"));
  });

  it("probes only while signed out, and a probe that works ends the lapse", async () => {
    let answer = false;
    let probes = 0;
    const { signIn, posted, tick } = setup({
      probe: () => {
        probes += 1;
        return Promise.resolve(answer);
      },
    });
    await signIn.probeIfDue();
    expect(probes).toBe(0);
    await signIn.failed();
    await signIn.probeIfDue();
    expect(probes).toBe(0);
    tick(PROBE_MS);
    await signIn.probeIfDue();
    expect(probes).toBe(1);
    answer = true;
    tick(PROBE_MS);
    await signIn.probeIfDue();
    expect(probes).toBe(2);
    expect(posted.at(-1)).toBe(worksAgainMessage("alienware", { summary: false, sessions: 0 }));
  });

  it("tries again on the next failure when the direct message couldn't be posted", async () => {
    let fail = true;
    const posted: string[] = [];
    const { signIn } = setup({
      postDm: (text) => {
        if (fail) return Promise.reject(new Error("slack is down"));
        posted.push(text);
        return Promise.resolve({ channel: "D1", id: "1" });
      },
    });
    await signIn.failed();
    fail = false;
    await signIn.failed();
    expect(posted).toEqual([signedOutDm("alienware")]);
  });
});
