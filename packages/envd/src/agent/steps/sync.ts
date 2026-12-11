import type { StepPayloads } from "../inputs.js";
import { jobError, type JobPayloads } from "../../protocol/jobs.js";
import type { StepEnv } from "../executor.js";
import { envContext, handleOf } from "./common.js";

/** Code on the host equals the desired tree, and compiled files and secrets are staged. */
export async function sync(s: StepEnv): Promise<unknown> {
  const p = s.job.payload as StepPayloads["sync"];
  const h = handleOf(s);

  const secrets: Record<string, string> = {};
  const missing: string[] = [];
  for (const sec of p.compiled.secrets) {
    const ref = p.secrets[sec.name];
    const value = ref ? await s.deps.secrets(ref) : null;
    if (value === null) {
      if (sec.required) missing.push(sec.name);
      continue;
    }
    secrets[sec.name] = value;
    s.secretValues.add(value);
  }
  if (missing.length) {
    throw jobError("policy", `required secrets have no value: ${missing.join(", ")}`, {
      retryable: false, needsHuman: s.deps.secretsSetBy === "relay"
        ? `run pixie-env secret set ${missing[0]} in the project's worktree, which asks for its value, then run pixie-env up again`
        : `set projects.${p.compiled.project}.secrets.${missing[0]} in ~/.pixie-env/config.yaml`,
    });
  }

  const { treeId, bytes } = await s.runtime.syncSource(h, p.source, s.ctx);
  s.ctx.log({ level: "info", msg: `synced tree ${treeId.slice(0, 12)} (${bytes} bytes)` });
  await s.runtime.stage(h, p.compiled, secrets);
  s.observe({ syncedTreeId: p.source.treeId });
  return { treeId: p.source.treeId, bytes };
}
