import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/index.js";
import { profileDirWith } from "./helpers.js";

let dir = "";
const saved = process.env.OB_PROFILE_DIR;
beforeEach(() => { dir = profileDirWith(); process.env.OB_PROFILE_DIR = dir; });
afterEach(() => { if (saved === undefined) delete process.env.OB_PROFILE_DIR; else process.env.OB_PROFILE_DIR = saved; });

const run = (argv: string[], stdin = "") => {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => stdin });
  return { code, out: out.join("\n"), err: err.join("\n") };
};

describe("ob prose reader: the reader's description", () => {
  it("prints the built-in owner with what they know by default", () => {
    const r = run(["prose", "reader"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^The reader:\n.*read it once, with nothing else open/s);
    expect(r.out).toContain("They know:");
    expect(r.out).toContain("GitHub, pull requests, Slack and Claude Code");
    expect(r.out).not.toContain("could not follow");
  });

  it("prints the person's own description and knowledge when set", () => {
    run(["profile", "set", "communication.reader", "A product manager who reads the pull requests."]);
    run(["profile", "set", "communication.reader_knows", '["the billing service","Stripe"]']);
    const r = run(["prose", "reader"]);
    expect(r.out).toContain("A product manager who reads the pull requests.");
    expect(r.out).toContain("- the billing service\n- Stripe");
    expect(r.out).not.toContain("Claude Code");
  });

  it("refuses an unknown reader", () => {
    expect(run(["prose", "reader", "--reader", "boss"]).code).toBe(64);
  });
});

describe("ob prose learn: a correction is recorded in the person's own settings", () => {
  it("records a sentence that stopped them, with why, and a part they did not need", () => {
    expect(run(["prose", "learn", "--sentence", "a b c", "--why", "what x meant"]).code).toBe(0);
    expect(run(["prose", "learn", "--skip", "d e f"]).code).toBe(0);
    const local = readFileSync(join(dir, "profile.local.yaml"), "utf8");
    expect(local).toContain("reader_stumbles");
    expect(local).toContain("reader_skips");
    const r = run(["prose", "reader"]);
    expect(r.out).toContain('"a b c" what x meant');
    expect(r.out).toContain("d e f");
  });

  it("adds a word with its plain replacement, which the rule check then flags", () => {
    expect(run(["prose", "check", "-"], "The amber list is long.\n").code).toBe(0);
    expect(run(["prose", "learn", "--word", "amber list", "--say", "the list of reviews that wait"]).code).toBe(0);
    run(["prose", "learn", "--word", "blue queue", "--say", "the queue of merges"]);
    const r = run(["prose", "check", "-"], "The amber list is long.\n");
    expect(r.code).toBe(1);
    expect(r.out).toContain("the list of reviews that wait");
    expect(run(["prose", "check", "-"], "The blue queue is long.\n").code).toBe(1);
  });

  it("refuses a learn with nothing to record, or a word without what to say", () => {
    expect(run(["prose", "learn"]).code).toBe(64);
    expect(run(["prose", "learn", "--word", "amber list"]).code).toBe(64);
  });
});

describe("the reader settings", () => {
  it("keeps all six reader settings personal: the description, knowledge, stumbles, skips, words and model", () => {
    const s = run(["profile", "schema"]).out;
    for (const k of ["communication.reader", "communication.reader_knows", "communication.reader_stumbles", "communication.reader_skips", "communication.reader_words", "communication.reader_model"])
      expect(s.split("\n").find((l) => l.startsWith(`${k} `))).toContain("personal");
  });

  it("reads sonnet as the reader model by default", () => {
    expect(run(["profile", "context", "hello"]).out).toContain("communication.reader_model): sonnet");
  });
});
