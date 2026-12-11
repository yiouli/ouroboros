// Builds the fixture repository once for the whole run, outside any test's time limit, and hands
// its folder to every test file; fixtureRepo() copies it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { buildFixtureRepo, fixtureGitEnv } from "./fixture-repo-build.js";

declare module "vitest" {
  interface ProvidedContext { fixtureTemplate: string }
}

export default function setup(project: TestProject): () => void {
  const base = mkdtempSync(join(tmpdir(), "ob-fixture-template-"));
  buildFixtureRepo(base, fixtureGitEnv(join(base, "gitconfig")));
  project.provide("fixtureTemplate", base);
  return () => rmSync(base, { recursive: true, force: true });
}
