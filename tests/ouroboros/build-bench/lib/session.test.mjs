import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runSession } from "./session.mjs";

test("a hold that is never cleared ends with its grace", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "session-"));
  // Stands in for Claude Code: answers its first message, then waits.
  writeFileSync(join(dir, "claude"), `#!/usr/bin/env node
process.stdin.once("data", () => console.log(JSON.stringify({ type: "result", result: "All set" })));
process.stdin.on("end", () => process.exit(0));
`);
  chmodSync(join(dir, "claude"), 0o755);
  const log = [];
  const s = await runSession({ agent: "a", task: "t", model: "m", effort: "e", authEnv: { PATH: `${dir}:${process.env.PATH}` }, spawnHere: dir, streamPath: join(dir, "stream.jsonl"),
    strays: () => [], holding: () => true, decide: async () => ({ verdict: "done", reason: "closed" }), log: (m) => log.push(m),
    limits: { maxReplies: 1, timeoutMin: 1, strayGraceMin: 0, quietSec: 0, holdGraceMin: 0.1 } });
  assert.equal(s.status, "done");
  assert.ok(s.minutes >= 0.1, `held only ${s.minutes} min`);
  assert.ok(log.some((m) => /still holds/.test(m)));
});
