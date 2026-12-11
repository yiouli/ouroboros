import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkProse, loadWords } from "../src/prose-rules.js";
import { main } from "../src/index.js";

const rules = (text: string, only?: string[]) => checkProse(text, { only }).map((h) => h.rule);
const hits = (text: string, only?: string[]) => checkProse(text, { only });

describe("ob prose check: the rule check", () => {
  it("flags a listed in-house word, in any case, with what to say instead", () => {
    const h = hits("The second Check Round found two problems.");
    expect(h.map((x) => x.rule)).toEqual(["word"]);
    expect(h[0]!.message).toContain("one pass of the design check");
  });

  it("matches a listed word only as a whole word or phrase", () => {
    expect(rules("The checkround script is fine.")).toEqual([]);
  });

  it("flags the engine's three reviewer terms", () => {
    expect(rules("The test has spec: null for now.")).toContain("word");
    expect(rules("Each flowId maps to one scenario.")).toContain("word");
    expect(rules("Every catalog row has a test.")).toContain("word");
  });

  it("adds the words the caller passes, such as the reader's own", () => {
    expect(rules("The amber list is long.")).toEqual([]);
    expect(checkProse("The amber list is long.", { extraWords: { "amber list": "the list of reviews that wait" } }).map((h) => h.message)).toEqual([
      expect.stringContaining("the list of reviews that wait"),
    ]);
  });

  it("flags a numbered pointer that a verb or a possessive follows", () => {
    expect(rules("Row 6.2 says the change differs.")).toEqual(["pointer"]);
    expect(rules("It is task 2.1's activity.")).toEqual(["pointer"]);
    expect(rules("Version 15 adds the rows.")).toEqual(["pointer"]);
    expect(rules("§4 holds the rules.")).toEqual(["pointer"]);
  });

  it("flags a bare comment id of six or more digits", () => {
    expect(rules("Your answers are in comment 7026828810.")).toEqual(["pointer"]);
  });

  it("passes a number in parentheses, a pointer no verb follows, and a line that only says where things are", () => {
    expect(rules("The hooks are pinned (section 10.1 says so).")).toEqual([]);
    expect(rules("The rules are in section 4 of the design.")).toEqual([]);
    expect(rules("See section 4 for the rules.")).toEqual([]);
    expect(rules("It ran 12 times in 2026.")).toEqual([]);
  });

  it("flags words that only make sense inside the work", () => {
    expect(rules("As discussed, the cache goes.")).toEqual(["inside"]);
    expect(rules("This session found the bug.")).toEqual(["inside"]);
    expect(rules("It meets G2 now.")).toEqual(["inside"]);
    expect(rules("The earlier draft was longer.")).toEqual(["inside"]);
  });

  it("flags connector dashes, and passes hyphenated words", () => {
    expect(rules("The deploy finished — but the version did not move.")).toEqual(["dash"]);
    expect(rules("The deploy finished – but late.")).toEqual(["dash"]);
    expect(rules("We moved on -- fast.")).toEqual(["dash"]);
    expect(rules("It works - mostly.")).toEqual(["dash"]);
    expect(rules("A read-only flag is fine.")).toEqual([]);
    expect(rules("- a list item\n- another")).toEqual([]);
  });

  it("flags a label and colon in front of the point, and passes a listed layout label, a list intro and a time", () => {
    expect(rules("Net effect: rename this.")).toEqual(["label"]);
    expect(rules("**Bottom line:** the cache was stale.")).toEqual(["label"]);
    expect(rules("Link: https://example.com/x")).toEqual([]);
    expect(rules("Reason: the cache was stale.")).toEqual([]);
    expect(rules("The steps are these:\n- one\n- two")).toEqual([]);
    expect(rules("The fix landed on main at 10:30.")).toEqual([]);
  });

  it("flags an arrow between words", () => {
    expect(rules("The request -> the design.")).toEqual(["arrow"]);
    expect(rules("The request → the design.")).toEqual(["arrow"]);
  });

  it("flags a sentence of more than 40 words outside a list, and not a sentence of 40", () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => (i === 0 ? "Word" : "word")).join(" ") + ".";
    expect(rules(words(41))).toEqual(["long"]);
    expect(rules(words(40))).toEqual([]);
    expect(rules(`- ${words(41)}`)).toEqual([]);
  });

  it("counts a sentence across the lines of its paragraph and reports the line it starts on", () => {
    const text = `First short one.\n\nThe new step gathers the request, the design before and after and the check record, maps every change\nto the part of the system it touches, traces the effects, frames the decisions, writes the sections in a fixed order\nwith fixed headings, and posts the comment.`;
    expect(hits(text).map((h) => [h.rule, h.line])).toEqual([["long", 3]]);
  });

  it("skips fenced code, inline code, block quotes, link targets, HTML comments and table separators", () => {
    expect(rules("```\na -- b\nRow 6.2 says\n```")).toEqual([]);
    expect(rules("Run `a -- b` and `check round` here.")).toEqual([]);
    expect(rules("> As discussed — quoted.")).toEqual([]);
    expect(rules("Read [the guide](https://x.example/check-round--a)."))
      .toEqual([]);
    expect(rules("<!-- check round — note -->")).toEqual([]);
    expect(rules("| a | b |\n|---|---|")).toEqual([]);
  });

  it("skips a Proof section that holds ob's proof marker, up to the next heading", () => {
    const text = "## Proof\n<!-- ob-proof v1 {} -->\nRow 6.2 says it — twice.\n\n## Risks\nNet effect: a risk.";
    expect(hits(text).map((h) => [h.rule, h.line])).toEqual([["label", 6]]);
  });

  it("runs only the named rules with only", () => {
    expect(rules("Net effect: check round — here.", ["dash"])).toEqual(["dash"]);
    expect(rules("Net effect: check round — here.", ["dash", "label"]).sort()).toEqual(["dash", "label"]);
  });

  it("reads ob's word list from the plugin, with terms of two or more words or coined names, and the layout labels", () => {
    const w = loadWords();
    expect(w.words["check round"]).toBe("one pass of the design check");
    expect(Object.keys(w.words)).toEqual(expect.arrayContaining(["spec: null", "flowid", "catalog row"]));
    expect(w.labels).toEqual(expect.arrayContaining(["Link", "Reason", "http", "https"]));
  });
});

describe("ob prose check: the command", () => {
  const run = (argv: string[], stdin = "") => {
    const out: string[] = [];
    const err: string[] = [];
    const code = main(["prose", ...argv], { out: (s) => out.push(s), err: (s) => err.push(s), stdin: () => stdin });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("prints <line>: <rule>: <text> per hit and exits 1", () => {
    const f = join(mkdtempSync(join(tmpdir(), "ob-prose-")), "m.md");
    writeFileSync(f, "A fine line.\nRow 6.2 says so.\n");
    const r = run(["check", f]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^2: pointer: .*Row 6\.2 says so\./);
  });

  it("reads standard input for -, and exits 0 with nothing printed on clean text", () => {
    const r = run(["check", "-"], "The cache was stale again.\n");
    expect(r).toEqual({ code: 0, out: "", err: "" });
  });

  it("takes --only and prints JSON with --json", () => {
    const r = run(["check", "-", "--only", "dash", "--json"], "Net effect: it broke — again.\n");
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toEqual([expect.objectContaining({ line: 1, rule: "dash" })]);
  });

  it("refuses an unknown rule and a missing file", () => {
    expect(run(["check", "-", "--only", "nope"]).code).toBe(64);
    expect(run(["check", "/nonexistent/x.md"]).code).toBe(2);
  });
});
