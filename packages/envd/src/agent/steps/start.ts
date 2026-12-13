import type { StepPayloads } from "../inputs.js";
import { posix } from "node:path";
import { COMPILED_FILES, EDGE_SERVICE, pinImages } from "@pixie/env-spec";
import { jobError, type JobPayloads } from "../../protocol/jobs.js";
import type { StepEnv } from "../executor.js";
import { handleOf, hostPaths, requireExpiry } from "./common.js";

/** How Docker reports a pull of a digest the registry no longer holds. */
const IMAGE_GONE = /manifest unknown|manifest for \S+ not found|failed to resolve reference .*: not found/i;

/** The boot marker for this job's boot id holds exit 0. Never a port check (design §7.4). */
export async function start(s: StepEnv): Promise<unknown> {
  const p = s.job.payload as StepPayloads["start"];
  const h = handleOf(s);
  await requireExpiry(s, h);
  // The host pulls each built image by digest, or runs the one the local builder loaded; it never builds.
  if (p.compiled.builds.length) {
    const pinned = pinImages(p.compiled, p.pins ?? {});
    const t = await s.runtime.transport(h);
    await t.writeFile(posix.join(hostPaths(p.compiled).compiledDir, COMPILED_FILES.overlay), pinned.files[COMPILED_FILES.overlay]!);
  }
  // A selection names its services and the edge proxy, which nothing depends on but every route goes through (GH-1149).
  const services = p.services ?? (p.compiled.selected ? [...p.compiled.selected, EDGE_SERVICE] : undefined);
  const ticket = await s.runtime.up(h, p.compiled, { generation: s.job.generation, ...(services ? { services } : {}) }, s.ctx);
  s.ctx.log({ level: "info", msg: `boot ${ticket.bootId} started${p.warm ? " (warm)" : ""}` });
  const out = await s.runtime.awaitBoot(h, ticket, p.compiled.ready.timeoutMs, s.ctx);
  const finishedAt = s.ctx.now();
  s.observe({ boot: { bootId: out.bootId, generation: s.job.generation, exitCode: out.exitCode, startedAt: ticket.startedAt, finishedAt } });
  if (out.exitCode !== 0) {
    // ECR expired an image after resolve found it (design §5.7 Retention): the build step resolves again and rebuilds it.
    const gone = out.logTail.find((l) => IMAGE_GONE.test(l));
    // Job errors carry fixed wording; the boot's output stays on its host, read through env_logs (design §5.4, §14.2).
    const image = Object.values(p.pins ?? {}).map((x) => x.image).find((i) => gone?.includes(i));
    if (gone) throw jobError("image_gone", `a pinned image is gone from the registry${image ? `: ${image}` : ""}`, { retryable: false });
    throw jobError("boot_failed", `compose up exited ${out.exitCode}; its output stays on the env's host: read it with env_logs`, { retryable: false });
  }
  return { bootId: out.bootId };
}
