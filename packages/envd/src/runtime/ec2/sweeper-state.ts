/**
 * The account sweeper as envd sees it (design §12.5): the region's /pixie/sweeper/last-run, which each
 * sweeper run rewrites, read in every reap scan; and the hosted executor's refusal to create anything in a
 * region with no sweeper, unless its profile's sweeper.skip_regions names it.
 */
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { jobError } from "../../protocol/jobs.js";
import type { SweeperState } from "../../protocol/types.js";

export const LAST_RUN_PARAMETER = "/pixie/sweeper/last-run";

export interface SweeperProbe {
  lastRun(region: string): Promise<SweeperState>;
}

/** What the setup and the sweeper's runs write: `{"installed":true}`, then `{"at":"<ISO time>",...}`. */
export function parseLastRun(value: string | undefined): SweeperState {
  try {
    const at = Date.parse(String((JSON.parse(value ?? "{}") as { at?: unknown }).at ?? ""));
    return { found: true, lastRunAt: Number.isNaN(at) ? null : at };
  } catch {
    return { found: true, lastRunAt: null };
  }
}

export class SsmSweeperProbe implements SweeperProbe {
  private readonly clients = new Map<string, { send(c: unknown): Promise<any> }>();

  /** `parameter`: the hosted stack names its sweeper's parameter per executor (ACX-18). */
  constructor(private readonly client?: (region: string) => { send(c: unknown): Promise<any> }, private readonly parameter = LAST_RUN_PARAMETER) {}

  private ssm(region: string) {
    if (!this.clients.has(region)) this.clients.set(region, this.client?.(region) ?? new SSMClient({ region }));
    return this.clients.get(region)!;
  }

  async lastRun(region: string): Promise<SweeperState> {
    try {
      const out = await this.ssm(region).send(new GetParameterCommand({ Name: this.parameter }));
      return parseLastRun(out.Parameter?.Value);
    } catch (err) {
      if ((err as { name?: string }).name === "ParameterNotFound") return { found: false, lastRunAt: null };
      throw err;
    }
  }
}

/** The sweeper the EC2 runtime and the builder check before they create anything in a region. */
export interface SweeperGuard {
  probe: SweeperProbe;
  /** sweeper.skip_regions: regions the operator opted out of the sweeper. */
  skipRegions: readonly string[];
}

/** Throws a policy error when the region has no sweeper and isn't opted out; `what` names what was refused. */
export async function requireSweeper(g: SweeperGuard | undefined, region: string, what: string): Promise<void> {
  if (!g || g.skipRegions.includes(region)) return;
  let s: SweeperState;
  try {
    s = await g.probe.lastRun(region);
  } catch (err) {
    if ((err as { name?: string }).name !== "AccessDeniedException") throw err;
    throw jobError("policy", `can't tell whether ${region} has an account sweeper: the executor's role may not read ${LAST_RUN_PARAMETER}`,
      { retryable: false, needsHuman: "write to the service's support with this message" });
  }
  if (s.found) return;
  throw jobError("policy", `refusing ${what} in ${region}: the account has no sweeper there (${LAST_RUN_PARAMETER} is missing), so nothing would remove what the executor leaves if it is lost`,
    { retryable: false, needsHuman: "write to the service's support with this message" });
}
