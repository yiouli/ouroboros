import { homedir } from "node:os";
import { resolve } from "node:path";
import { configuredProjectId } from "../src/server/core/project/functions/matchProject";

// biome-ignore lint/complexity/useLiteralKeys: env var
const globalClaudeDir = process.env["GLOBAL_CLAUDE_DIR"];
export const globalClaudeDirectoryPath =
  globalClaudeDir !== undefined && globalClaudeDir !== ""
    ? resolve(globalClaudeDir)
    : resolve(homedir(), ".claude");

// biome-ignore lint/complexity/useLiteralKeys: env var
const fixtureRoot = process.env["CCV_E2E_FIXTURE_ROOT"] ?? "/tmp/ccv-e2e";

/** The sample transcripts ran in the configured repository `demo` and its worktree: one project. */
export const projectIds = {
  sampleProject: configuredProjectId(resolve(fixtureRoot, "demo")),
} as const;
