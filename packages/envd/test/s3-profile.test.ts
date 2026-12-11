/**
 * ACX-3: profile/s3.ts reads the operator profile from the stack's bucket and reloads it on change; a key can't
 * place a file outside the copy, and what's deleted in the bucket is deleted from the copy.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { S3Profile } from "../src/profile/s3.js";
import { FakeBucket } from "./aws-fakes.js";

const CONFIG = (days: number) => `executor:\n  evidence_days: ${days}\nprojects:\n  shop:\n    plugin: projects/shop/plugin.ts\n    runtimes: { default: ec2, allowed: [ec2] }\n`;

describe("ACX-3: the operator profile from the stack's bucket", () => {
  it("copies profile/ to the executor's disk, and the profile's relative paths are the copy's", async () => {
    const bucket = new FakeBucket();
    await bucket.put("profile/config.yaml", CONFIG(30));
    await bucket.put("profile/projects/shop/plugin.ts", "export default { name: 'shop' };\n");
    await bucket.put("evidence/vr_x/manifest.json", "{}");
    const dir = join(mkdtempSync(join(tmpdir(), "pixie-prof-")), "profile");
    const p = new S3Profile({ store: bucket, dir });
    expect(await p.sync()).toBe(true);
    expect(readFileSync(join(dir, "projects/shop/plugin.ts"), "utf8")).toContain("shop");
    expect(existsSync(join(dir, "vr_x"))).toBe(false);
    const cfg = loadConfig(dir);
    expect(cfg.executor.evidenceDays).toBe(30);
    expect(cfg.projects.shop!.plugin).toBe(join(dir, "projects/shop/plugin.ts"));
    // Nothing changed: no copy, no reload.
    expect(await p.sync()).toBe(false);
  });

  it("a changed or deleted object is copied or removed and onChange runs; a key escaping the copy is skipped", async () => {
    const bucket = new FakeBucket();
    await bucket.put("profile/config.yaml", CONFIG(30));
    await bucket.put("profile/projects/old/plugin.ts", "x");
    const dir = join(mkdtempSync(join(tmpdir(), "pixie-prof-")), "profile");
    const changes: number[] = [];
    const p = new S3Profile({ store: bucket, dir, pollMs: 20, onChange: () => void changes.push(loadConfig(dir).executor.evidenceDays) });
    await p.start();
    try {
      // Only the config's content changes: same keys, a new ETag.
      await bucket.put("profile/config.yaml", CONFIG(9));
      await expect.poll(() => changes, { timeout: 2_000 }).toEqual([9]);
      await bucket.put("profile/config.yaml", CONFIG(7));
      await bucket.remove(["profile/projects/old/plugin.ts"]);
      await bucket.put("profile/../escape.txt", "x");
      await expect.poll(() => changes, { timeout: 2_000 }).toEqual([9, 7]);
      expect(existsSync(join(dir, "projects/old/plugin.ts"))).toBe(false);
      expect(existsSync(join(dir, "..", "escape.txt"))).toBe(false);
    } finally { p.stop(); }
  });
});
