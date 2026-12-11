/**
 * builders.<region> in the operator profile (spec-reference.md) and the store's builders table
 * (design §8.6): the builder's defaults and the row that lets envd find its builder and data volume
 * again after a restart.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { controlConfig, parseConfig } from "../src/config.js";
import { SCHEMA_VERSION, SqliteStore as Store } from "../src/control/store-sqlite.js";

/** A builders.<region> entry with the network every builder needs, and `more` of its fields. */
const builder = (more = "") => `builders:\n  us-east-2: { subnets: [subnet-a, subnet-b], security_group: sg-envd${more} }\n`;

describe("builders.<region> (BLD-1)", () => {
  it("defaults to an m7i.4xlarge with a 60 GB disk and the pixie-envd-builder profile", () => {
    const c = parseConfig(`${builder(", ami: ami-1")}limits: { max_parallel_builds: 3 }\n`);
    expect(c.builders["us-east-2"]).toEqual({
      region: "us-east-2", instance_type: "m7i.4xlarge", root_gb: 60, abandon_days: 14, subnets: ["subnet-a", "subnet-b"],
      security_group: "sg-envd", instance_profile: "pixie-envd-builder", ami: "ami-1", max_parallel_builds: 3, pool_size: 0,
    });
  });

  it("keeps what the entry sets", () => {
    const c = parseConfig("builders:\n  us-east-2: { instance_type: m7i.2xlarge, root_gb: 80, subnets: [subnet-z], security_group: sg-b, max_parallel_builds: 1 }\n");
    expect(c.builders["us-east-2"]).toMatchObject({ instance_type: "m7i.2xlarge", root_gb: 80, subnets: ["subnet-z"], security_group: "sg-b", max_parallel_builds: 1 });
  });

  it("still loads a profile written for the kept builder: data_gb and idle_minutes no longer mean anything (GH-983)", () => {
    const c = parseConfig(builder(", data_gb: 500, idle_minutes: 30"));
    expect(c.builders["us-east-2"]).toMatchObject({ root_gb: 60 });
    expect(c.builders["us-east-2"]).not.toHaveProperty("data_gb");
    expect(c.builders["us-east-2"]).not.toHaveProperty("idle_minutes");
  });

  it("refuses an entry without subnets or a security group, and a disk size that isn't a number", () => {
    expect(() => parseConfig("builders:\n  eu-west-1: {}\n")).toThrow(/builders\.eu-west-1\.subnets must list subnets/);
    expect(() => parseConfig("builders:\n  eu-west-1: { subnets: [subnet-a] }\n")).toThrow(/builders\.eu-west-1\.security_group is required/);
    expect(() => parseConfig(builder(", root_gb: big"))).toThrow(/builders\.us-east-2\.root_gb/);
    expect(parseConfig("").builders).toEqual({});
  });
});

describe("builders.<region>.pool_size (GH-983)", () => {
  it("keeps no stopped VMs by default, takes a whole number of them, and refuses a negative or fractional one", () => {
    expect(parseConfig(builder()).builders["us-east-2"]!.pool_size).toBe(0);
    expect(parseConfig(builder(", pool_size: 2")).builders["us-east-2"]!.pool_size).toBe(2);
    expect(() => parseConfig(builder(", pool_size: -1"))).toThrow(/builders\.us-east-2\.pool_size/);
    expect(() => parseConfig(builder(", pool_size: 1.5"))).toThrow(/builders\.us-east-2\.pool_size/);
  });
});

describe("holds in the operator profile (design §12.5)", () => {
  it("reads builders.<region>.abandon_days, 14 by default, and projects.<p>.lifecycle.max_hold, 7 days by default (HOLD-3, HOLD-5)", () => {
    const c = parseConfig(`projects:\n  hello: {}\n${builder()}`);
    expect(c.builders["us-east-2"]!.abandon_days).toBe(14);
    expect(c.projects.hello!.lifecycle.maxHoldMs).toBe(7 * 86_400_000);
    const set = parseConfig(`projects:\n  hello:\n    lifecycle: { max_hold: 2d }\n${builder(", abandon_days: 30")}`);
    expect(set.builders["us-east-2"]!.abandon_days).toBe(30);
    expect(set.projects.hello!.lifecycle.maxHoldMs).toBe(2 * 86_400_000);
    expect(() => parseConfig(builder(", abandon_days: 0"))).toThrow(/builders\.us-east-2\.abandon_days must be a positive whole number/);
    expect(() => parseConfig("projects:\n  hello:\n    lifecycle: { max_hold: forever }\n")).toThrow(/projects\.hello\.lifecycle\.max_hold must be a duration/);
  });
});

describe("builders.<region>.abandon_hours, the short hold of a throwaway machine's builder (design §12.5)", () => {
  it("holds the builder that many hours in place of abandon_days", () => {
    expect(parseConfig(builder(", abandon_hours: 2")).builders["us-east-2"]!.abandon_days).toBeCloseTo(2 / 24, 12);
  });

  it("refuses a fraction of an hour, zero, and both forms at once", () => {
    expect(() => parseConfig(builder(", abandon_hours: 1.5"))).toThrow(/builders\.us-east-2\.abandon_hours must be a positive whole number/);
    expect(() => parseConfig(builder(", abandon_hours: 0"))).toThrow(/abandon_hours must be a positive whole number/);
    expect(() => parseConfig(builder(", abandon_hours: 2, abandon_days: 1"))).toThrow(/set one of builders\.us-east-2\.abandon_days and builders\.us-east-2\.abandon_hours/);
  });
});

describe("the builders table (BLD-14)", () => {
  const handle = { region: "us-east-2", instanceId: "i-1", volumeId: "vol-1", az: "us-east-2a", instanceType: "m7i.4xlarge", sshDir: "/s" };

  it("keeps each machine's builder per region, and survives envd reopening the store", () => {
    const path = join(mkdtempSync(join(tmpdir(), "store-")), "env.db");
    const s = new Store(path);
    s.putBuilder("m1", handle, 100);
    s.putBuilder("m1", { ...handle, instanceId: "i-2" }, 200);
    s.touchBuilder("m1", "us-east-2", 300);
    s.putBuilder("m2", { ...handle, volumeId: "vol-9" }, 100);
    s.close();
    const again = new Store(path);
    expect(again.getBuilder("m1", "us-east-2")).toEqual({ machine_id: "m1", region: "us-east-2", instance_id: "i-2", volume_id: "vol-1", az: "us-east-2a", handle: { ...handle, instanceId: "i-2" }, last_contact: 300 });
    expect(again.listBuilders("m1").map((b) => b.volume_id)).toEqual(["vol-1"]);
    expect(again.getBuilder("m1", "eu-west-1")).toBeUndefined();
  });

  it("is a new table: a version-2 store gains it and keeps its builds", () => {
    const path = join(mkdtempSync(join(tmpdir(), "store-")), "env.db");
    new Store(path).close();
    const raw = new DatabaseSync(path);
    raw.exec("DROP TABLE builders; ALTER TABLE envs DROP COLUMN hold_ms; ALTER TABLE envs DROP COLUMN public_token; ALTER TABLE envs DROP COLUMN public_provider; PRAGMA user_version = 2");
    raw.exec(`INSERT INTO image_builds (id, key, request_hash, project, principal, state, builder_region, deadline_s, queued_at) VALUES ('bld_1', 'k', 'h', 'p', 'u', 'done', 'local', 60, 1)`);
    raw.close();
    const s = new Store(path);
    expect((s.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    expect(s.getBuild("bld_1")).toMatchObject({ key: "k" });
    s.putBuilder("m1", handle, 1);
    expect(s.listBuilders()).toHaveLength(1);
  });
});

describe("the registry in the operator config (design §5.7)", () => {
  const SHOP = "projects:\n  shop:\n    repo: /r\n";
  const REG = "registries: { ecr: { registry: 123456789012.dkr.ecr.us-east-2.amazonaws.com } }\n";

  it("puts environments' images under env_prefix, which must be one of the prefixes (RET-3)", () => {
    expect(parseConfig(SHOP + REG, "/s").registries.ecr.envPrefix).toBe("pixie/");
    expect(parseConfig(`${SHOP}registries: { ecr: { prefixes: [pixie/, rbb/], env_prefix: rbb/ } }\n`, "/s").registries.ecr.envPrefix).toBe("rbb/");
    // The controller names environments' images by the configured prefix, and by pixie/ when none is set.
    expect(controlConfig(parseConfig(`${SHOP}registries: { ecr: { prefixes: [pixie/, rbb/], env_prefix: rbb/ } }\n`, "/s")).envImagePrefix).toBe("rbb/");
    expect(controlConfig(parseConfig(SHOP + REG, "/s")).envImagePrefix).toBe("pixie/");
    expect(() => parseConfig(`${SHOP}registries: { ecr: { prefixes: [rbb/], env_prefix: pixie/ } }\n`, "/s")).toThrow(/registries\.ecr\.env_prefix pixie\/ must be one of registries\.ecr\.prefixes \(rbb\/\)/);
    // ECR names repositories in lowercase only, so a prefix with a capital is refused when the profile loads.
    expect(() => parseConfig(`${SHOP}registries: { ecr: { prefixes: [rbb/Machine-A/] } }\n`, "/s")).toThrow(/registries\.ecr\.prefixes rbb\/Machine-A\/ can't start an ECR repository name/);
    // A profile that serves only the image API's own prefixes still loads.
    expect(parseConfig(`${SHOP}registries: { ecr: { prefixes: [rbb/] } }\n`, "/s").registries.ecr.prefixes).toEqual(["rbb/"]);
  });
});
