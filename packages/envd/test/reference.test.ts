import { cpSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { check, compile, loadSpec } from "@pixie/env-spec";
import { describe, expect, it } from "vitest";
import { GitWorkspace } from "../src/agent/source.js";
import { serviceUnit } from "../src/service.js";

const LARGE = fileURLToPath(new URL("../examples/large-stack/", import.meta.url));

describe("examples/large-stack (design §15, increment 7)", () => {
  it("is a 15-service spec that compiles for ec2 with the web, api, files and rt routes", async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "large-")));
    cpSync(LARGE, repo, { recursive: true });
    const spec = await loadSpec({ repoRoot: repo }, new GitWorkspace().specFs);
    expect(Object.keys(spec.services).sort()).toEqual(["admin", "api", "clickhouse", "ingest", "localstack", "mailpit", "migrate", "opensearch",
      "postgres", "rabbitmq", "realtime", "redis", "scheduler", "web", "worker"]);
    expect(check(spec, { allow: [] }).filter((f) => f.level === "error")).toEqual([]);
    const c = compile(spec, {
      envId: "env_1", slug: "main-1a2b", generation: 1, runtime: "ec2", gateway: { port: 7480, domain: "localhost" },
      paths: { root: "/home/ubuntu/pixie/env_1/src", compiledDir: "/home/ubuntu/pixie/env_1/compiled" }, dataOutputs: {}, secretNames: ["SESSION_SIGNING_KEY"], digests: {},
    });
    expect(Object.keys(c.urls)).toEqual(expect.arrayContaining(["web", "api", "files", "rt"]));
    expect(c.urls.files).toBe("http://files.main-1a2b.localhost:7480");
    expect(c.verify.scenarios["signed-in"]).toMatchObject({ runner: "playwright", spec: "scenarios/signed-in.spec.ts" });
  });
});

describe("service units (T13)", () => {
  const input = (home: string) => ({ node: "/usr/local/bin/node", envd: "/usr/local/lib/node_modules/@pixie/envd/dist/bin/envd.js", stateDir: `${home}/.pixie-env`, home });

  it("ships a systemd user unit and a launchd agent matching the generator", async () => {
    await expect(serviceUnit("linux", input("%h")).content).toMatchFileSnapshot("../service/pixie-envd.service");
    await expect(serviceUnit("darwin", input("/Users/USER")).content).toMatchFileSnapshot("../service/com.pixie.envd.plist");
  });

  it("restarts envd on failure and keeps it alive", () => {
    expect(serviceUnit("linux", input("/home/a")).content).toContain("Restart=on-failure");
    expect(serviceUnit("darwin", input("/Users/a")).content).toContain("<key>KeepAlive</key><true/>");
  });

  it("carries the installing shell's PATH, so envd finds the AWS CLI and Session Manager plugin", () => {
    const path = "/home/a/.local/bin:/usr/bin";
    expect(serviceUnit("linux", { ...input("/home/a"), path }).content).toContain(`Environment="PATH=${path}"`);
    expect(serviceUnit("darwin", { ...input("/Users/a"), path }).content).toContain(`<key>PATH</key><string>${path}</string>`);
  });
});
