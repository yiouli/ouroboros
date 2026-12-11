/**
 * What an executor that serves several organizations deletes when one's account is deleted (docs/hosted-envd-service):
 * its pushed source, and through the scan job's `purge`, everything the executor says it keeps for that organization.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ObjectCache } from "../src/agent/object-cache.js";
import { reapScan } from "../src/agent/steps/lifecycle.js";
import { StepError } from "../src/protocol/jobs.js";

const A = "org_aaaaaaaaaaaa", B = "org_bbbbbbbbbbbb";

describe("an organization's pushed source", () => {
  it("is deleted with its checkouts, and another organization's, or one whose id only starts the same, is kept", () => {
    const root = mkdtempSync(join(tmpdir(), "pixie-sources-"));
    const cache = new ObjectCache({ root, now: () => Date.now(), gitSource: async () => null, served: async () => new Set() } as never);
    for (const key of [`${A}.shop`, `${A}.api`, `${B}.shop`, `${A}x.shop`]) {
      mkdirSync(join(root, `${key}.git`, "objects"), { recursive: true });
      mkdirSync(join(root, "checkouts", key, "t1"), { recursive: true });
      writeFileSync(join(root, "checkouts", key, "t1", "file"), "x");
    }
    expect(cache.purge(`${A}.`)).toBe(2);
    expect(readdirSync(root).filter((n) => n.endsWith(".git")).sort()).toEqual([`${A}x.shop.git`, `${B}.shop.git`]);
    expect(readdirSync(join(root, "checkouts")).sort()).toEqual([`${A}x.shop`, `${B}.shop`]);
    expect(cache.purge(`${A}.`)).toBe(0);
    // A prefix that isn't one organization's is refused, so a mistake can't empty the store.
    for (const bad of ["", "org_", A, `${A}/`, "../"]) expect(() => cache.purge(bad), bad).toThrow(/refusing to delete source/);
    expect(existsSync(join(root, `${B}.shop.git`))).toBe(true);
  });
});

describe("a scan job that carries purge", () => {
  const ctx = { log() {}, heartbeat: async () => {} };
  const env = (payload: object, purgeTenant?: (t: string, c?: unknown) => Promise<Record<string, number>>) => ({
    job: { payload: { runtime: "ec2", project: "shop", machineId: "ex-1", renewOnly: true, purge: true, ...payload } },
    runtime: { reaper: { managed: async () => { throw new Error("a purge lists no instances"); } } },
    ctx, deps: { ...(purgeTenant ? { purgeTenant } : {}) },
  }) as never;

  it("deletes what the scope's organization keeps, answers with the counts, and scans nothing", async () => {
    const asked: unknown[] = [];
    const out = await reapScan(env({ scope: { region: "us-east-2", tenant: A } }, async (t, c) => { asked.push(t, c); return { secrets: 3, repositories: 2, source: 1, projects: 1 }; }));
    // The job's own context goes with it, so removing the organization's builder can wait for its VM and heartbeat.
    expect(asked).toEqual([A, ctx]);
    expect(out).toEqual({ purged: { secrets: 3, repositories: 2, source: 1, projects: 1 } });
  });

  it("is refused on an executor that keeps nothing by organization, and for a scope that names none", async () => {
    const none = (await reapScan(env({ scope: { region: "us-east-2", tenant: A } })).catch((e) => e)) as StepError;
    expect(none).toBeInstanceOf(StepError);
    expect(none.error).toMatchObject({ code: "policy", retryable: false });
    await expect(reapScan(env({ scope: { region: "us-east-2" } }, async () => ({})))).rejects.toThrow(/keeps nothing by organization to delete/);
  });
});
