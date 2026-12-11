/** I8 Data provider (design §5.8): gets an env's data into a known state. */
import type { DataSpec } from "@pixie/env-spec";
import type { DataState, RuntimeHandle } from "../protocol/types.js";
import type { Runtime, StepContext } from "../runtime/types.js";
import type { CompiledEnv } from "@pixie/env-spec";

export type { DataState };

export interface DataContext {
  envId: string;
  generation: number;
  spec: DataSpec;
  compiled: CompiledEnv;
  runtime: Runtime;
  handle: RuntimeHandle;
  step: StepContext;
  /** When this boot started; a one-shot counts only if it ran after it. */
  bootStartedAt?: number | null;
}

export interface DataProvider {
  readonly kind: "migrate" | "pg-template" | "volume-snapshot";
  /** Once per project and machine, e.g. make sure the shared server and golden database exist. */
  prepare?(ctx: DataContext): Promise<void>;
  /** After start, before ready. Idempotent per generation. */
  provision(ctx: DataContext): Promise<DataState>;
  /** Back to the post-seed state, for deterministic verification runs. */
  reset(ctx: DataContext): Promise<DataState>;
  release(ctx: DataContext): Promise<void>;
  /**
   * Outputs known before provisioning (e.g. the per-env database URL), so the first boot can use them. Pure.
   * `serverEnv` is the Compose environment of the spec's `server` service, where a provider finds its credentials.
   */
  plannedOutputs?(spec: DataSpec, env: { id: string; slug: string; serverEnv?: Record<string, string> }): Record<string, string>;
}

export type DataProviders = Partial<Record<DataSpec["provider"], DataProvider>>;
