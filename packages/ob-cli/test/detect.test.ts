import { describe, expect, it } from "vitest";
import { DETECTORS, FIELDS } from "../src/index.js";
import { fakeRun, gitAnswers, pnpmMonorepo, pythonRepo, repo } from "./repos.js";

const all = (root: string, run = fakeRun(gitAnswers)) => Object.assign({}, ...Object.values(DETECTORS).map((d) => d({ root, run })));

describe("detectors", () => {
  it("read a pnpm monorepo's name, its GitHub repository and its trunk", () => {
    expect(all(pnpmMonorepo())).toEqual({
      "project.name": "shop",
      "project.repo": "acme/shop",
      "source_control.trunk": "main",
    });
  });

  it("read a Python project's name", () => {
    expect(all(pythonRepo(), fakeRun({}))).toEqual({ "project.name": "ledger" });
  });

  it("return nothing rather than guess when the repo says nothing", () => {
    const v = all(repo({ "README.md": "" }), fakeRun({}));
    expect(v["source_control.trunk"]).toBeUndefined();
  });

  it("never fill a never-guess field, and exist for every detector the schema names", () => {
    const filled = new Set(Object.keys(all(pnpmMonorepo())));
    for (const [path, def] of Object.entries(FIELDS)) {
      if (def.neverGuess) { expect(def.detect, path).toBeUndefined(); expect(filled.has(path), path).toBe(false); }
      if (def.detect) expect(DETECTORS[def.detect], path).toBeDefined();
    }
    // And no detector fills a field the schema no longer has.
    const named = new Set(Object.values(FIELDS).map((d) => d.detect).filter(Boolean));
    expect(Object.keys(DETECTORS).filter((d) => !named.has(d))).toEqual([]);
  });
});
