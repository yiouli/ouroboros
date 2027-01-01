import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaudeRunner } from "../src/session.js";
import { numberUnits, proseFingerprint, proseRead, readStatus } from "../src/prose-read.js";
import { main } from "../src/index.js";
import { profileDirWith } from "./helpers.js";

let dir = "";
let state = "";
const saved = { ...process.env };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ob-read-"));
  state = join(dir, "state");
  process.env.OB_PROFILE_DIR = profileDirWith();
  process.env.OB_PROSE_LOCK = join(dir, "prose-read.lock");
});
afterEach(() => { process.env = { ...saved }; });

const file = (name: string, text: string) => { const f = join(dir, name); writeFileSync(f, text); return f; };

/** A fake claude: the first call answers the follow question, the second the need question. */
function fake(follow: (n: number) => unknown[], need: (n: number) => unknown[], calls: { args: string[]; input: string; env: NodeJS.ProcessEnv; cwd?: string }[] = []): ClaudeRunner {
  return (args, o) => {
    calls.push({ args, input: o.input, env: o.env, cwd: o.cwd });
    const n = (o.input.match(/\[\d+\]/g) ?? []).length;
    const system = readFileSync(args[args.indexOf("--system-prompt-file") + 1]!, "utf8");
    const reply = system.includes("whether that person can follow it") ? { units: follow(n), retelling: "It says a thing." } : { units: need(n) };
    return { ok: true, stdout: JSON.stringify({ result: JSON.stringify(reply) }) };
  };
}
const allOk = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, v: "ok" }));
const allKeep = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, n: "keep" }));

const TEXT = `# Title

The first sentence is here. The second one follows it.

- one item in a list
- another item

| a | b |
| --- | --- |
| x | y |

\`\`\`
code is not numbered
\`\`\`
<!-- a comment -->
`;

describe("numbering the units", () => {
  it("numbers each sentence, list item, table row and heading, and leaves code, separators and comments unnumbered", () => {
    const { numbered, units } = numberUnits(TEXT);
    expect(units.map((u) => u.text)).toEqual(["# Title", "The first sentence is here.", "The second one follows it.", "- one item in a list", "- another item", "| a | b |", "| x | y |"]);
    expect(numbered).toContain("[2] The first sentence is here. [3] The second one follows it.");
    expect(numbered).toContain("| --- | --- |");
    expect(numbered).toContain("code is not numbered");
    expect(numbered).not.toContain("a comment");
    expect(units[1]!.words).toBe(5);
    expect(units[3]!.line).toBe(5);
  });
});

describe("the pointer paragraph", () => {
  it("leaves a paragraph that only says where things are unnumbered, so the reader never judges it", () => {
    const text = "The total now counts quantity.\n\nPart of [SHOP-7](https://x/7), built against its design in #40; PR 2 of 3, stacked on #41. The design is approved.\n\nResolves SHOP-9.\n\nPart of the work is a fix. It ships today.\n";
    const { numbered, units } = numberUnits(text);
    expect(units.map((u) => u.text)).toEqual(["The total now counts quantity.", "Part of the work is a fix.", "It ships today."]);
    expect(numbered).toContain("Part of [SHOP-7](https://x/7), built against its design in #40; PR 2 of 3, stacked on #41. The design is approved.");
    expect(numbered).not.toMatch(/\[\d+\] Part of \[SHOP-7\]/);
    expect(numbered).toContain("Resolves SHOP-9.");
  });
});

describe("the fingerprint", () => {
  it("ignores line endings, trailing spaces and a Proof section with ob's marker", () => {
    const a = "Hello there.\n\n## Proof\n<!-- ob-proof v1 {} -->\nrows\n\n## Risks\nNone.\n";
    const b = "Hello there.  \r\n\r\n## Risks\r\nNone.\r\n";
    expect(proseFingerprint(a)).toBe(proseFingerprint(b));
    expect(proseFingerprint(a)).not.toBe(proseFingerprint("Hello.\n"));
  });
});

describe("ob prose read", () => {
  it("makes two model calls with no tools, settings or Claude Code variables but the sign-in token, and passes a clean text", () => {
    const calls: { args: string[]; input: string; env: NodeJS.ProcessEnv; cwd?: string }[] = [];
    process.env.CLAUDECODE = "1";
    process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "token";
    const r = proseRead({ file: file("m.md", TEXT), reader: "owner", seen: [], state, runner: fake(allOk, allKeep, calls) });
    expect(r.code).toBe(0);
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.args).toEqual(expect.arrayContaining(["-p", "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence", "--model", "sonnet"]));
      expect(c.input).toContain("[1] # Title");
      expect(c.env.CLAUDECODE).toBeUndefined();
      expect(c.env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
      expect(c.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("token");
      expect(c.env.OB_NESTED).toBe("1");
      expect(c.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    }
    expect(r.result!.pass).toBe(true);
    expect(r.result!.sentences).toBe(7);
    expect(r.result!.retelling).toBe("It says a thing.");
  });

  it("computes the two shares and fails condition 1 past 21% of units flagged as a word, a pointer or a phrase", () => {
    const follow = (n: number) => allOk(n).map((u) => (u.id <= 2 ? { id: u.id, v: "pointer", q: "Row 6.2", why: "unseen row" } : u.id === 3 ? { id: 3, v: "packed", q: "x", why: "y" } : u));
    const r = proseRead({ file: file("m.md", TEXT), reader: "owner", seen: [], state, runner: fake(follow, allKeep) });
    expect(r.code).toBe(1);
    expect(r.result!.keyShare).toBeCloseTo(2 / 7);
    expect(r.result!.flaggedShare).toBeCloseTo(3 / 7);
    expect(r.result!.findings[0]).toMatchObject({ id: 1, kind: "pointer", unit: "# Title" });
    expect(r.result!.pass).toBe(false);
  });

  it("passes condition 1 at 21% of units flagged, the line the owner set, and fails above it", () => {
    const text = Array.from({ length: 24 }, (_, i) => `- Item ${i + 1} is here.`).join("\n") + "\n";
    const flag = (k: number) => (n: number) => allOk(n).map((u) => (u.id <= k ? { id: u.id, v: "word", q: "x", why: "y" } : u));
    const five = proseRead({ file: file("a.md", text), reader: "owner", seen: [], state, runner: fake(flag(5), allKeep) });
    expect(five.result!.keyShare).toBeCloseTo(5 / 24);
    expect(five.result!.pass).toBe(true);
    const six = proseRead({ file: file("b.md", text), reader: "owner", seen: [], state, runner: fake(flag(6), allKeep) });
    expect(six.result!.pass).toBe(false);
  });

  it("counts the words of units the reader could do without, leaving out wordy, against condition 2", () => {
    const need = (n: number) => allKeep(n).map((u) => (u.id === 2 || u.id === 3 ? { id: u.id, n: "deep", why: "detail" } : u.id === 4 ? { id: 4, n: "wordy", why: "w" } : u));
    const r = proseRead({ file: file("m.md", TEXT), reader: "owner", seen: [], state, runner: fake(allOk, need) });
    expect(r.result!.spareShare).toBeCloseTo(10 / r.result!.words);
    expect(r.result!.spare.map((s) => s.kind)).toEqual(["deep", "deep", "wordy"]);
    expect(r.result!.pass).toBe(r.result!.spareShare <= 0.2);
  });

  it("keeps a chain per file: a rewrite longer than the first draft fails condition 3, and a pass ends the chain", () => {
    const f = file("m.md", TEXT);
    const failing = (n: number) => allOk(n).map((u) => (u.id <= 3 ? { id: u.id, v: "word", q: "x", why: "y" } : u));
    const first = proseRead({ file: f, reader: "owner", seen: [], state, runner: fake(failing, allKeep) });
    expect(first.result!.read).toBe(1);
    writeFileSync(f, TEXT.replace("The second one follows it.", "The second one follows it, and it adds a good many more words here."));
    const second = proseRead({ file: f, reader: "owner", seen: [], state, runner: fake(allOk, allKeep) });
    expect(second.result!.read).toBe(2);
    expect(second.result!.firstWords).toBe(first.result!.words);
    expect(second.result!.pass).toBe(false);
    writeFileSync(f, TEXT);
    const third = proseRead({ file: f, reader: "owner", seen: [], state, runner: fake(allOk, allKeep) });
    expect(third.result!).toMatchObject({ read: 3, pass: true });
    const fourth = proseRead({ file: f, reader: "owner", seen: [], state, runner: fake(allOk, allKeep) });
    expect(fourth.result!.read).toBe(1);
  });

  it("with reads 3, runs three reads and judges on the middle one, counting once in the chain", () => {
    // The follow question flags 0, 3 and 1 of the 7 units in the three reads; the middle is 1.
    const flags = [0, 3, 1];
    let call = 0;
    const runner: ClaudeRunner = (args, o) => {
      const system = readFileSync(args[args.indexOf("--system-prompt-file") + 1]!, "utf8");
      const n = (o.input.match(/\[\d+\]/g) ?? []).length;
      if (!system.includes("whether that person can follow it")) return { ok: true, stdout: JSON.stringify({ result: JSON.stringify({ units: allKeep(n) }) }) };
      const k = flags[call++]!;
      const units = allOk(n).map((u) => (u.id <= k ? { id: u.id, v: "word", q: `w${u.id}`, why: "unknown" } : u));
      return { ok: true, stdout: JSON.stringify({ result: JSON.stringify({ units, retelling: `read ${call}` }) }) };
    };
    const r = proseRead({ file: file("m.md", TEXT), reader: "owner", seen: [], state, runner, reads: 3 });
    expect(call).toBe(3);
    expect(r.result!.keyShare).toBeCloseTo(1 / 7);
    expect(r.result!.findings).toHaveLength(1);
    expect(r.result!.retelling).toBe("read 3");
    expect(r.result!.readShares!.map((x) => Math.round(x.keyShare * 7))).toEqual([0, 3, 1]);
    expect(r.result!.read).toBe(1);
    expect(r.code).toBe(0);
  });

  it("writes a record under the text's fingerprint, which ob prose status finds", () => {
    const f = file("m.md", TEXT);
    expect(readStatus(f, state)).toBeUndefined();
    const r = proseRead({ file: f, reader: "owner", seen: [], state, runner: fake(allOk, allKeep) });
    expect(existsSync(join(state, "prose", "reads", `${r.result!.fingerprint}.json`))).toBe(true);
    expect(readStatus(f, state)!.fingerprint).toBe(r.result!.fingerprint);
    writeFileSync(f, TEXT + "\nOne more line.\n");
    expect(readStatus(f, state)).toBeUndefined();
  });

  it("asks again once when a reply lacks a verdict for every unit, then exits 3", () => {
    let n = 0;
    const short: ClaudeRunner = (args, o) => { n++; return fake(() => [{ id: 1, v: "ok" }], allKeep)(args, o); };
    const r = proseRead({ file: file("m.md", TEXT), reader: "owner", seen: [], state, runner: short });
    expect(n).toBe(2);
    expect(r.code).toBe(3);
  });

  it("exits 3 when claude fails", () => {
    const r = proseRead({ file: file("m.md", TEXT), reader: "owner", seen: [], state, runner: () => ({ ok: false, stdout: "" }) });
    expect(r.code).toBe(3);
  });

  it("gives the first question the reader and their stumbles, and the second the job, the skips and what they read", () => {
    const calls: { args: string[]; input: string; env: NodeJS.ProcessEnv }[] = [];
    main(["prose", "learn", "--sentence", "the gaps as questions"], { out: () => {}, err: () => {} });
    main(["prose", "learn", "--skip", "how the fix was found"], { out: () => {}, err: () => {} });
    const systems: string[] = [];
    const spy: ClaudeRunner = (args, o) => { systems.push(readFileSync(args[args.indexOf("--system-prompt-file") + 1]!, "utf8")); return fake(allOk, allKeep, calls)(args, o); };
    proseRead({ file: file("m.md", TEXT), reader: "owner", seen: [file("req.md", "Please add a channel per session.")], job: file("job.md", "A confirmation of a request."), state, runner: spy });
    const [follow, need] = systems;
    expect(follow).toContain('"the gaps as questions"');
    expect(follow).toContain("Please add a channel per session.");
    expect(follow).not.toContain("how the fix was found");
    expect(need).toContain("how the fix was found");
    expect(need).toContain("A confirmation of a request.");
    expect(need).toContain("Please add a channel per session.");
  });

  it("prints both instructions and the numbered message with --print-input, calling no model", () => {
    main(["prose", "learn", "--skip", "how the fix was found"], { out: () => {}, err: () => {} });
    const out: string[] = [];
    process.env.OB_CLAUDE_BIN = "/nonexistent/claude";
    const code = main(["prose", "read", file("m.md", TEXT), "--print-input"], { out: (s) => out.push(s), err: () => {} });
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("whether that person can follow it");
    expect(text).toContain("whether that person needs each part of it");
    expect(text).toContain("how the fix was found");
    expect(text).toContain("A message from an agent to the person it works with.");
    expect(text).toContain("[1] # Title");
  });

  it("uses other instructions files when OB_PROSE_READER_FILE and OB_PROSE_NEEDS_FILE name them", () => {
    process.env.OB_PROSE_READER_FILE = file("r.md", "NAIVE READER whether that person can follow it");
    process.env.OB_PROSE_NEEDS_FILE = file("n.md", "NAIVE NEEDS");
    const systems: string[] = [];
    const spy: ClaudeRunner = (args, o) => { systems.push(readFileSync(args[args.indexOf("--system-prompt-file") + 1]!, "utf8")); return fake(allOk, allKeep)(args, o); };
    proseRead({ file: file("m.md", TEXT), reader: "owner", seen: [], state, runner: spy });
    expect(systems[0]).toContain("NAIVE READER");
    expect(systems[1]).toContain("NAIVE NEEDS");
  });
});
