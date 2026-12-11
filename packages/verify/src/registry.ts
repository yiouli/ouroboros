/** The runners and drivers a run can use. The core registry holds the core runners and drivers; extensions add theirs. */
import { AgentCaseRunner, type AgentRunnerOptions } from "./case-runners/agent.js";
import { BrowserCaseRunner, type BrowserRunnerOptions } from "./case-runners/browser.js";
import { CommandCaseRunner } from "./case-runners/command.js";
import { EvalCaseRunner } from "./case-runners/eval.js";
import { HttpCaseRunner } from "./case-runners/http.js";
import { BenchCaseRunner, ProfileCaseRunner } from "./case-runners/measure.js";
import { TimelineCaseRunner } from "./case-runners/timeline.js";
import { BrowserDriver, type BrowserDriverOptions } from "./drivers/browser.js";
import { CommandDriver } from "./drivers/command.js";
import { FileDriver } from "./drivers/file.js";
import { HttpDriver } from "./drivers/http.js";
import { LogDriver } from "./drivers/log.js";
import type { Registry } from "./run.js";

export interface CoreRegistryOptions {
  /** Where the browser runner finds Playwright for a project with none, and what it holds its clips to. */
  browser?: BrowserRunnerOptions;
  /** Where the browser driver finds Playwright for a project with none; default the browser runner's modules folder. */
  browserDriver?: BrowserDriverOptions;
  /** The command an `agent` case starts, and the MCP server its agent reaches the run's drivers through. */
  agent?: AgentRunnerOptions;
}

export function coreRegistry(o: CoreRegistryOptions = {}): Registry {
  const runners = [new CommandCaseRunner(), new HttpCaseRunner(), new BrowserCaseRunner(o.browser), new TimelineCaseRunner(), new EvalCaseRunner(), new BenchCaseRunner(), new ProfileCaseRunner(), new AgentCaseRunner(o.agent)];
  const modules = o.browserDriver?.modules ?? o.browser?.modules;
  const drivers = [new CommandDriver(), new HttpDriver(), new BrowserDriver({ ...o.browserDriver, ...(modules ? { modules } : {}) }), new FileDriver(), new LogDriver()];
  return { runners: new Map(runners.map((r) => [r.name, r])), drivers: new Map(drivers.map((d) => [d.name, d])) };
}
