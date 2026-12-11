/**
 * Gate approvals (design §11.4): what `pixie-env verify approve` pins for a scenario and what the verify step
 * compares it with. Shared by the local API, which approves, and the executor, which checks.
 */
import { createHash } from "node:crypto";
import type { CompiledEnv, LoadedSpec, SpecFs } from "@pixie/env-spec";
import { IpcError } from "./protocol/ipc.js";
import { StepError } from "./protocol/jobs.js";

type Scenario = CompiledEnv["verify"]["scenarios"][string];

/** A scenario from a loaded spec, as the compiler would emit it. */
export function normalizeScenario(spec: LoadedSpec, name: string): Scenario {
  const sc = spec.xenv.verify.scenarios[name];
  if (!sc) throw new IpcError("not_found", `no scenario named ${name}; the spec has ${Object.keys(spec.xenv.verify.scenarios).join(", ") || "none"}`);
  return sc;
}

/** sha256 of a scenario's spec file (playwright), or of its definition (http, command). */
export async function scenarioHash(fs: SpecFs, root: string, sc: Scenario): Promise<string> {
  const h = createHash("sha256");
  if (sc.runner === "playwright" && sc.spec) {
    const text = await fs.readFile(`${root}/${sc.spec}`);
    if (text === null) throw new StepError({ code: "policy", message: `scenario ${sc.name}: ${sc.spec} does not exist in ${root}`, retryable: false });
    return h.update(text).digest("hex");
  }
  return h.update(JSON.stringify(sc)).digest("hex");
}
