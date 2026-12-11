import type { StepPayloads } from "../inputs.js";
import type { JobPayloads } from "../../protocol/jobs.js";
import type { StepEnv } from "../executor.js";
import { handleOf, requireExpiry } from "./common.js";

/** Every built service has an image the image API built or already held, pinned by digest (design §5.7). */
export async function build(s: StepEnv): Promise<unknown> {
  const p = s.job.payload as StepPayloads["build"];
  const h = handleOf(s);
  await requireExpiry(s, h);
  const { plan, result } = await s.deps.builder.build(p, s.job.envId, s.job.generation, s.ctx);
  s.observe({ images: result.images });
  return {
    built: plan.services.filter((x) => x.needed).map((x) => x.name), seconds: result.seconds,
    services: Object.fromEntries(Object.entries(result.images).map(([k, v]) => [k, { image: v.image, reason: v.reason, ...(v.buildId ? { buildId: v.buildId } : {}) }])),
  };
}
