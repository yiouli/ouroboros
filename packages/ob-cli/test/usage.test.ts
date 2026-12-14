import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heavyIn, limitsOf, patternOf, readUsage, recordPeak, setMaxSessions, usageList, watchTree, type Machine } from "../src/usage.js";

describe("a command's pattern", () => {
  it("keeps the program and its first plain word, so runs of one activity group together", () => {
    expect(patternOf("pnpm test")).toBe("pnpm test");
    expect(patternOf("pnpm --filter @pixie/ob-cli test")).toBe("pnpm test");
    expect(patternOf("/usr/bin/pnpm -r --no-bail test -- --reporter dot")).toBe("pnpm test");
    expect(patternOf("pnpm run build")).toBe("pnpm run build");
    expect(patternOf("make lint")).toBe("make lint");
  });

  it("keeps unrelated commands apart", () => {
    expect(patternOf("pnpm install")).not.toBe(patternOf("pnpm test"));
    expect(patternOf("pnpm install && pnpm test")).toBe("pnpm install && pnpm test");
    expect(patternOf("pnpm install && pnpm test")).not.toBe(patternOf("pnpm test"));
  });

  it("writes down no value, secret, file argument or number", () => {
    expect(patternOf("API_KEY=sekret-123 node scripts/alloc.js --token=abc 1500")).toBe("node scripts/alloc.js");
    expect(patternOf("node scripts/alloc.js 200")).toBe("node scripts/alloc.js");
    expect(patternOf("curl -H 'Authorization: Bearer ghp_aaaaaaaaaaaaaaaaaaaaaaaa' https://x")).toBe("curl");
    expect(patternOf("gh issue comment 69 --body-file /tmp/x.md")).toBe("gh issue");
    expect(patternOf("deploy ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe("deploy");
    expect(patternOf("tool abcdef12345")).toBe("tool");
    expect(patternOf("bash /home/someone/secret-place/run.sh")).toBe("bash");
  });

  it("names an interpreter's script, and drops wrappers and builtins that do no work", () => {
    expect(patternOf("bash tests/ouroboros/evals.sh hello-check-skill")).toBe("bash tests/ouroboros/evals.sh");
    expect(patternOf("cd packages/ob-cli && timeout 300 nice pnpm test")).toBe("pnpm test");
    expect(patternOf("env FOO=1 sudo make build; echo done")).toBe("make build");
    expect(patternOf("cd x")).toBeNull();
  });

  it("keeps pipelines and command lists in order", () => {
    expect(patternOf("git log --oneline | head -5")).toBe("git log && head");
  });
});

const machine: Machine = { cores: 16, memoryGb: 32, diskMbps: 160 };

describe("heavy, on this machine", () => {
  it("divides the machine's totals by the most sessions allowed, 16 by default", () => {
    const state = mkdtempSync(join(tmpdir(), "ob-home-"));
    expect(limitsOf(machine, state)).toEqual({ maxSessions: 16, cpu: 1, memoryGb: 2, diskMbps: 10 });
    setMaxSessions(state, 4);
    expect(limitsOf(machine, state)).toEqual({ maxSessions: 4, cpu: 4, memoryGb: 8, diskMbps: 40 });
  });

  it("calls a command heavy when a pattern whose parts it holds, in order, peaked above any share", () => {
    const usage = {
      "pnpm install && pnpm test": { cpu: 0.5, memoryGb: 3, diskMbps: 1, runs: 1, last: "" },
      "git status": { cpu: 0.1, memoryGb: 0.1, diskMbps: 0.1, runs: 9, last: "" },
      "make build": { cpu: 0.2, memoryGb: 0.1, diskMbps: 50, runs: 1, last: "" },
    };
    const limits = { maxSessions: 16, cpu: 1, memoryGb: 2, diskMbps: 10 };
    expect(heavyIn("pnpm install && pnpm test && git status", usage, limits)).toBe("pnpm install && pnpm test");
    expect(heavyIn("make build", usage, limits)).toBe("make build");
    expect(heavyIn("pnpm test", usage, limits)).toBeUndefined();
    expect(heavyIn("git status", usage, limits)).toBeUndefined();
  });
});

describe("the usage file", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ob-usage-")); });

  it("raises each peak, counts runs and never lowers what it saw", () => {
    recordPeak(dir, "node scripts/alloc.js", { cpu: 1, memoryGb: 1.5, diskMbps: 2 });
    recordPeak(dir, "node scripts/alloc.js", { cpu: 0.5, memoryGb: 0.2, diskMbps: 9 });
    expect(readUsage(dir)["node scripts/alloc.js"]).toMatchObject({ cpu: 1, memoryGb: 1.5, diskMbps: 9, runs: 2 });
  });

  it("lists patterns with their peaks and whether each is heavy here", () => {
    recordPeak(dir, "pnpm install", { cpu: 2, memoryGb: 1, diskMbps: 80 });
    recordPeak(dir, "git status", { cpu: 0.1, memoryGb: 0.05, diskMbps: 0 });
    const out = usageList(dir, { maxSessions: 16, cpu: 1, memoryGb: 2, diskMbps: 10 });
    expect(out).toMatch(/pnpm install +2\.0 cores +1\.0 GB +80\.0 MB\/s +1 run +heavy/);
    expect(out).toMatch(/git status +0\.1 cores +0\.1 GB +0\.0 MB\/s +1 run *$/m);
  });
});

describe("watching a command's processes", () => {
  const kids: ReturnType<typeof spawn>[] = [];
  afterEach(() => { for (const k of kids) k.kill(); });

  it.runIf(process.platform === "linux")("keeps the peak memory and CPU of the whole tree until its root exits", async () => {
    // A shell whose child holds about 300 MB for 2.5 s while spinning a core.
    const root = spawn("sh", ["-c", `node -e 'const b = Buffer.alloc(300 * 1024 * 1024, 1); const end = Date.now() + 2500; while (Date.now() < end) b[0]++;'`]);
    kids.push(root);
    const peak = await watchTree(root.pid!, 200);
    expect(peak.memoryGb).toBeGreaterThan(0.25);
    expect(peak.cpu).toBeGreaterThan(0.5);
    expect(peak.diskMbps).toBeGreaterThanOrEqual(0);
  });
});

it("ob usage set max-sessions writes the machine's setting", () => {
  const state = mkdtempSync(join(tmpdir(), "ob-home-"));
  setMaxSessions(state, 1000);
  expect(JSON.parse(readFileSync(join(state, "machine.json"), "utf8"))).toEqual({ max_sessions: 1000 });
});
