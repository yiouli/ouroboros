/**
 * Acceptance check 9 (design §16): during checks 7 and 8, `grep -c <marker>` over a dump of the hosted Postgres
 * database, the hosted service's logs and a capture of every byte the broker forwards returns 0 (G6).
 *
 * The marker (hosted.ts, planted as harness.ts plants it self-hosted) is in a source comment of the tree the client
 * pushed, a spec label, every own service's start line, the secret's value in the customer account's Secrets Manager,
 * a database row check 8 inserted through env_sql, the bytes check 8 uploaded through the files route, and the
 * arguments of check 8's env_logs search. Each of the three is taken whole (staging.sh dump, logs all, capture).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { MIN } from "./harness.js";
import { HOSTED, markerCount, ready, staging, type Session } from "./hosted.js";

describe.skipIf(!HOSTED)("check 9: nothing of the marker reaches the hosted service (PIXIE_ENV_E2E_BYOC=1)", () => {
  let s: Session;

  beforeAll(async () => {
    s = await ready();
    // The broker logs a relay session, and writes its capture, as the session goes; the client's sessions are open now.
  }, 3 * 60 * MIN);

  it("grep -c <marker> over a dump of the hosted Postgres database returns 0", () => {
    const file = join(s.work, "pg-dump.sql");
    staging(s, "dump", file);
    const dump = readFileSync(file, "utf8");
    // It is the control plane's whole store: the organization, the environment and its jobs are in it.
    expect(dump).toContain("CREATE TABLE");
    expect(dump).toContain(s.envId!);
    expect(dump).toContain(s.executorId!);
    console.log(`pg_dump: ${dump.length} bytes`);
    expect(markerCount(dump, s.marker!)).toBe(0);
  }, 10 * MIN);

  it("grep -c <marker> over the hosted service's logs returns 0", () => {
    const logs = staging(s, "logs", "all");
    // Its whole journal since the service started: the control plane logs little (a relay session's metadata as it ends),
    // so the proof that this is all of it is the first line, systemd starting the service.
    expect(logs).toMatch(/Started pixie-cloud\.service/);
    console.log(`control plane log: ${logs.split("\n").length} lines`);
    expect(markerCount(logs, s.marker!)).toBe(0);
  }, 10 * MIN);

  it("grep -c <marker> over a capture of every byte the broker forwarded returns 0", () => {
    const file = join(s.work, "broker-capture.bin");
    staging(s, "capture", file);
    const bytes = readFileSync(file);
    // The large stack's tree, its pages, the uploaded bytes, the scenario's results and every call's answer crossed the relay.
    console.log(`broker capture: ${bytes.length} bytes`);
    expect(bytes.length).toBeGreaterThan(100_000);
    expect(markerCount(bytes, s.marker!)).toBe(0);
  }, 10 * MIN);
});
