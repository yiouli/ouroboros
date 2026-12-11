// The sampled runners: `eval`, which pools each item's samples and runs a short item again alone,
// and runs its broken version only when the case's definition changed or at the merge level;
// `bench`, which holds a number to its budget; and `profile`, whose profile file must be written
// by the run and hold something. Each runner's evidence check turns a pass it can't trust into an
// `error`.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { coreRegistry, runCase, worktreeTarget, type CaseDef } from "../src/index.js";

const scratch = () => mkdtempSync(join(tmpdir(), "sampled-"));
const reg = coreRegistry();
const kase = (over: Partial<CaseDef>): CaseDef => ({ schema: "ouroboros/case@1", id: "c", title: "t", component: "x", tier: "logic", runner: "eval", ...over });

// A fake evaluation command. plan.json gives each item the verdicts its samples take in turn, and
// the verdict every sample of the broken version takes. Every call is logged to calls.txt.
const EVAL = `const fs = require("fs"), path = require("path");
const a = process.argv.slice(2);
const get = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
fs.appendFileSync("calls.txt", a.join(" ") + "\\n");
const plan = JSON.parse(fs.readFileSync("plan.json", "utf8"));
const n = Number(get("--samples"));
const broken = a.includes("--broken");
const ids = get("--item") ? [get("--item")] : Object.keys(plan.items);
const rows = ids.map((id) => {
  const cur = "cur-" + id;
  const used = fs.existsSync(cur) ? Number(fs.readFileSync(cur, "utf8")) : 0;
  const samples = Array.from({ length: n }, (_, i) => ({ pass: broken ? plan.broken : plan.items[id][(used + i) % plan.items[id].length] }));
  if (!broken) fs.writeFileSync(cur, String(used + n));
  return { id, pass: samples.every((s) => s.pass), samples };
});
fs.mkdirSync(get("--out"), { recursive: true });
fs.writeFileSync(path.join(get("--out"), "results.json"), JSON.stringify({ rows }));
`;

function evalRepo(items: Record<string, boolean[]>, broken: boolean) {
  const root = scratch();
  writeFileSync(join(root, "eval.js"), EVAL);
  writeFileSync(join(root, "plan.json"), JSON.stringify({ items, broken }));
  const calls = () => { try { return readFileSync(join(root, "calls.txt"), "utf8").trim().split("\n"); } catch { return []; } };
  return { root, calls };
}
const evalCase = (over: Record<string, unknown> = {}) => kase({
  run: { argv: ["node", "eval.js", "--out", "{out}", "--samples", "{samples}"], item: ["--item", "{item}"], teeth: ["--broken"], samples: 3, pass: "2 of 3", ...over },
});

describe("the eval runner", () => {
  it("passes when every item passes and its broken version fails, with a report whose checks hold", async () => {
    const { root, calls } = evalRepo({ a: [true], b: [true] }, false);
    const r = await runCase(evalCase(), worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict, r.summary).toBe("pass");
    expect(r.samples).toEqual([{ item: "a", passed: 3, of: 3 }, { item: "b", passed: 3, of: 3 }]);
    expect(calls().filter((c) => c.includes("--broken"))).toHaveLength(1);
    expect(r.teeth).toEqual({ defHash: "", broken: "fails" });
    const report = r.evidence.find((e) => e.kind === "report")!;
    expect(report.checks.map((c) => [c.name, c.ok])).toEqual([["samples", true], ["graded", true], ["teeth", true]]);
  });

  it("gives error when its broken version passes too, since the eval can't tell it apart", async () => {
    const { root } = evalRepo({ a: [true], b: [true] }, true);
    const r = await runCase(evalCase(), worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict).toBe("error");
    expect(r.summary).toContain("teeth");
    // One reason, said once: the summary joins the check's detail with its own "so".
    expect(r.summary).toMatch(/the broken version passed too, and an eval that passes both can't tell them apart, so the pass can't be trusted$/);
    expect(r.summary.split(", so ").length).toBe(2);
    expect(r.teeth).toEqual({ defHash: "", broken: "passes" });
  });

  it("runs an item that passes one sample of three three more times alone, and passes it at four of six", async () => {
    const { root, calls } = evalRepo({ a: [true], b: [true, false, false, true, true, true] }, false);
    const r = await runCase(evalCase(), worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict, r.summary).toBe("pass");
    expect(r.samples).toEqual([{ item: "a", passed: 3, of: 3 }, { item: "b", passed: 4, of: 6 }]);
    const plain = calls().filter((c) => !c.includes("--broken"));
    expect(plain).toHaveLength(2);
    expect(plain[1]).toMatch(/--samples 3 --item b$/);
  });

  it("fails at an item still short of its pass after the samples it ran alone", async () => {
    const { root } = evalRepo({ a: [true], b: [false, false, true] }, false);
    const r = await runCase(evalCase(), worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict).toBe("fail");
    expect(r.failedStep).toBe("b");
    expect(r.samples).toContainEqual({ item: "b", passed: 2, of: 6 });
  });

  it("runs no broken version on a second run of an unchanged case, and runs it again once the case changes or at the merge level", async () => {
    const { root, calls } = evalRepo({ a: [true] }, false);
    const teethCalls = () => calls().filter((c) => c.includes("--broken")).length;
    const first = await runCase(evalCase(), worktreeTarget({ root }), reg, { outDir: join(root, "o1"), record: { defHash: "h1" } });
    expect(first.teeth).toEqual({ defHash: "h1", broken: "fails" });
    expect(teethCalls()).toBe(1);

    const second = await runCase(evalCase(), worktreeTarget({ root }), reg, { outDir: join(root, "o2"), record: { defHash: "h1" }, lastTeeth: first.teeth!.defHash });
    expect(second.verdict, second.summary).toBe("pass");
    expect(second.teeth).toBeUndefined();
    expect(teethCalls()).toBe(1);

    await runCase(evalCase(), worktreeTarget({ root }), reg, { outDir: join(root, "o3"), record: { defHash: "h2" }, lastTeeth: "h1" });
    expect(teethCalls()).toBe(2);
    await runCase(evalCase(), worktreeTarget({ root }), reg, { outDir: join(root, "o4"), record: { defHash: "h2", level: "merge" }, lastTeeth: "h2" });
    expect(teethCalls()).toBe(3);
  });

  it("gives error, not a pass, when every sample of its broken version is void", async () => {
    const root = scratch();
    writeFileSync(join(root, "eval.js"), `const fs = require("fs"), path = require("path");
const a = process.argv.slice(2), out = a[a.indexOf("--out") + 1], broken = a.includes("--broken");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "results.json"), JSON.stringify({ rows: [{ id: "a", pass: true, samples: [1, 2, 3].map(() => (broken ? { pass: false, void: "timeout" } : { pass: true })) }] }));
`);
    const r = await runCase(evalCase(), worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict).toBe("error");
    expect(r.teeth).toBeUndefined();
    expect(r.summary).toContain("broken version");
  });

  it("gives error when the command writes no results.json", async () => {
    const root = scratch();
    const r = await runCase(kase({ run: { argv: ["node", "-e", "0"] } }), worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict).toBe("error");
    expect(r.summary).toContain("results.json");
  });
});

describe("the bench runner", () => {
  const bench = (budget: Record<string, number>) => kase({ runner: "bench", run: { argv: ["node", "-e", "console.log(JSON.stringify({ ms: 250 }))"], read: { stdout_json: "$.ms" }, samples: 3, budget } });

  it("fails when its number is over budget.max, with what it allowed and what it read", async () => {
    const root = scratch();
    const r = await runCase(bench({ max: 200 }), worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict, r.summary).toBe("fail");
    expect(r.failedStep).toBe("budget.max");
    expect(r.steps.find((s) => s.id === "budget.max")).toMatchObject({ expected: "at most 200", seen: "250" });
    const numbers = r.evidence.find((e) => e.kind === "numbers")!;
    expect(numbers.checks.map((c) => [c.name, c.ok])).toEqual([["samples", true], ["same-target", true], ["spread", true]]);
  });

  it("passes inside its budget", async () => {
    const root = scratch();
    const r = await runCase(bench({ max: 300, min: 100 }), worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict, r.summary).toBe("pass");
    const numbers = JSON.parse(readFileSync(join(root, "out", "numbers.json"), "utf8"));
    expect(numbers).toMatchObject({ samples: 3, values: [250, 250, 250], value: 250, target: "worktree" });
  });
});

describe("the profile runner", () => {
  const profile = (body: string) => kase({ runner: "profile", run: { argv: ["node", "-e", `require("fs").writeFileSync(process.argv[1] + "/cpu.prof", ${JSON.stringify(body)})`, "{out}"], profile: "cpu.prof" } });

  it("gives error when the profile it wrote is empty", async () => {
    const root = scratch();
    const r = await runCase(profile(""), worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict).toBe("error");
    expect(r.summary).toContain("not-empty");
  });

  it("passes with a profile the run wrote that holds something", async () => {
    const root = scratch();
    const r = await runCase(profile("{\"nodes\":[]}"), worktreeTarget({ root }), reg, { outDir: join(root, "out") });
    expect(r.verdict, r.summary).toBe("pass");
    expect(r.evidence.find((e) => e.kind === "profile")).toMatchObject({ path: "cpu.prof", checks: [{ name: "written", ok: true }, { name: "not-empty", ok: true }] });
  });
});
