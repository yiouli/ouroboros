/**
 * The operator profile as envd reads it (design §7.4): what an operator decides and an agent must not edit.
 * The control plane, the executor and the local API each read the part they need.
 */
import type { PolicyFeature } from "@pixie/env-spec";
import type { LifecycleLimits } from "./lifecycle.js";

/** Operator settings for one project (from `~/.pixie-env/config.yaml`). */
export interface ProjectSettings {
  name: string;
  repo?: string;
  /** External spec; takes precedence over the repo's. */
  spec?: string;
  runtimes: { default?: string; allowed: string[]; params: Record<string, Record<string, unknown>> };
  /** Secret name → ref (`env:X`, `keychain:x`, `file:p`). */
  secrets: Record<string, string>;
  /** A secret ref to the deploy key served to builds that ask for ssh (projects.<p>.build_ssh_key). */
  buildSshKey?: string;
  pricing?: Record<string, number>;
  reap?: { protect: string[]; keepTag: string; stoppedOlderThanDays: number };
  /** Gate scenarios a person approved, by the sha256 of their spec (design §11.4). */
  gates?: Record<string, { specSha256: string }>;
  /** Compose features the policy lint refuses unless named here (design §14.3). */
  allow: readonly PolicyFeature[];
  /** The most a spec's lifecycle may ask for (design §12.1). */
  lifecycle: LifecycleLimits;
}
