// `ob-engine context init`: a project's first setup gives its records the default ontology.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contextCli } from "../../src/graph/cli.ts";

const DEFAULT = readFileSync(new URL("../../src/graph/ontology.default.yaml", import.meta.url), "utf8");

async function init(root: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await contextCli(["init"], { out: (s) => out.push(s), err: (s) => err.push(s) }, root, { ...process.env, OB_STORE_ROOT: root });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("ob-engine context init", () => {
  it("writes the default ontology into records that hold none", async () => {
    const root = mkdtempSync(join(tmpdir(), "ob-init-"));
    const r = await init(root);
    expect(r).toEqual({ code: 0, out: `wrote ${join(root, "context", "ontology.yaml")}`, err: "" });
    expect(readFileSync(join(root, "context", "ontology.yaml"), "utf8")).toBe(DEFAULT);
  });

  it("leaves an ontology the records already hold as it is", async () => {
    const root = mkdtempSync(join(tmpdir(), "ob-init-"));
    mkdirSync(join(root, "context"));
    writeFileSync(join(root, "context", "ontology.yaml"), "entities: {}\nlinks: {}\n");
    const r = await init(root);
    expect(r).toEqual({ code: 0, out: `kept ${join(root, "context", "ontology.yaml")}, which is already there`, err: "" });
    expect(readFileSync(join(root, "context", "ontology.yaml"), "utf8")).toBe("entities: {}\nlinks: {}\n");
  });
});
