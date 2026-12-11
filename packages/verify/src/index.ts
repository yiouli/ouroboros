export * from "./types.js";
export { Bundle, BUNDLE_SCHEMA_VERSION, readManifest, validateManifest } from "./bundle.js";
export { diff, snapshot, snapshotQuery, summarize, type DbDiff, type Snapshot, type TableDiff } from "./dbdiff.js";
export { deepEqual, describeFailure, jsonPath, pollExpect, type ExpectOutcome } from "./expect.js";
export { runVerdict, scenarioVerdict, shouldRetry } from "./flake.js";
export { verify, type VerifyOptions } from "./runner.js";
export { CommandRunner } from "./runners/command.js";
export { HttpRunner } from "./runners/http.js";
export { PlaywrightRunner, firstFailure, playwrightRun, runLocal, collect, WRAPPER_CONFIG } from "./runners/playwright.js";
export { GhCommitStatusReporter, statusReports, type StatusReport, type StatusReporter } from "./report-github.js";
export { urlTarget } from "./url-target.js";
export { evidenceSummary, runResult, tools, type VerifierTool } from "./tools.js";

import { CommandRunner } from "./runners/command.js";
import { HttpRunner } from "./runners/http.js";
import { PlaywrightRunner } from "./runners/playwright.js";
/** The three phase-1 runners. */
export const defaultRunners = () => [new PlaywrightRunner(), new HttpRunner(), new CommandRunner()];

// The run core of the catalog of cases (docs/ouroboros/implementation.md, section 12).
export * from "./case.js";
export * from "./run.js";
export { coreRegistry, type CoreRegistryOptions } from "./registry.js";
export { newRunId, runCase, teethDue, type RunCaseOptions } from "./run-case.js";
export { EvidenceFolder, type EvidenceEntry, type Redactor } from "./evidence.js";
export { accountChecks, checkEvidence, clipChecks, exchangeChecks, fileChecks, logChecks, numbersChecks, profileChecks, reportChecks, screenshotChecks, timelineChecks, traceChecks, type CheckInput } from "./evidence-checks.js";
export { clipSeconds, dominantShare, extractFrames, findFfmpeg, motionSeries, stillsOf, MOTION_DELTA, MOTION_MIN_PIXELS, type Still } from "./media.js";
export { BrowserCaseRunner, clipStart, framesCame, holdModule, projectPlaywright, RECORDING_STARTED, type BrowserRunnerOptions } from "./case-runners/browser.js";
export { processTarget, spawnCommand, urlRunTarget, worktreeTarget, type ProcessTargetOptions, type WorktreeTargetOptions } from "./targets.js";
export { CommandCaseRunner, DEFAULT_COMMAND_TIMEOUT } from "./case-runners/command.js";
export { HttpCaseRunner } from "./case-runners/http.js";
export { DEFAULT_PASS, EVAL_REPORT_SCHEMA, EvalCaseRunner, holds, passRule, passText, type PassRule } from "./case-runners/eval.js";
export { BenchCaseRunner, NUMBERS_SCHEMA, ProfileCaseRunner } from "./case-runners/measure.js";
export { declaredWaitMs, POLL_MS, TIMELINE_SCHEMA, TimelineCaseRunner, timelineStepProblems, type TimelineFile, type TimelineObservation, type TimelineStep } from "./case-runners/timeline.js";
export { BrowserDriver, type BrowserDriverOptions, type BrowserPage, type BrowserSession } from "./drivers/browser.js";
export { CommandDriver } from "./drivers/command.js";
export { FileDriver } from "./drivers/file.js";
export { HttpDriver } from "./drivers/http.js";
export { LogDriver } from "./drivers/log.js";
export { ACCOUNT_FILE, ACCOUNT_SCHEMA, AGENT_MCP_FILE, AgentCaseRunner, agentStepProblems, DRIVERS_SERVER, type AccountFile, type AccountStep, type AgentRunnerOptions, type DriversServer } from "./case-runners/agent.js";
export { AgentCommandError, askAgent, JUDGE_TIMEOUT_MS, judgeWith, type AgentCommandOptions } from "./agent-command.js";
export { BRIDGE_FILE, bridgeClient, DriverBridge, type BridgeAnswer, type BridgeClient, type BridgeTool, type DriverCall, type DriverBridgeOptions } from "./driver-bridge.js";
