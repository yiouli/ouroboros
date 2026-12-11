/** I10 Plugin hooks (design §5.10). Exported for plugin authors as @pixie/envd/plugin. */
import type { ExecResult } from "../protocol/types.js";

export interface PluginLogger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface PluginContext { secret(ref: string): Promise<string>; log: PluginLogger; fetch: typeof fetch }

/** A machine hook's context (design §5.10): the worktree on the developer's machine, before it is fingerprinted. */
export interface WorktreeContext extends PluginContext { project: string; worktree: string }

export interface EnvContext extends PluginContext {
  env: { id: string; slug: string; urls: Record<string, string>; project: string };
  exec(service: string, argv: string[]): Promise<ExecResult>;
  sql(service: string, db: string, query: string): Promise<unknown[][]>;
  /** Read a file shipped to the env (one in sync.ship_ignored). */
  readShippedFile(path: string): Promise<string>;
}

export interface EvidenceManifestLike { verdict: string; [k: string]: unknown }

export interface EnvPlugin {
  name: string;
  /** e.g. check that required gitignored .env files exist (existence only, never log contents). */
  beforeSync?(ctx: WorktreeContext): Promise<void>;
  afterReady?(ctx: EnvContext): Promise<void>;
  onVerifyResult?(manifest: EvidenceManifestLike, ctx: EnvContext): Promise<void>;
}

/** Thrown by a hook when only a person can fix the problem. The message is shown to agents verbatim. */
export class NeedsHuman extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NeedsHuman";
  }
}

export type HookName = "beforeSync" | "afterReady" | "onVerifyResult";

/** How steps reach a project's plugin. A project without one gets the no-op host. */
export interface PluginHost {
  /** The project's plugin, or null when it has none. */
  get(project: string): EnvPlugin | null;
  context(project: string): PluginContext;
}

export const noPlugins: PluginHost = {
  get: () => null,
  context: () => ({
    secret: async () => {
      throw new Error("no plugin secrets available");
    },
    log: { info() {}, warn() {}, error() {} },
    fetch: globalThis.fetch,
  }),
};
