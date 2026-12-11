import type { JobPayloads } from "../../protocol/jobs.js";
import type { StepContext } from "../../runtime/types.js";
import type { BuildEnded } from "../../protocol/images.js";
import type { ImageBuilder } from "../build/image-builder.js";

/**
 * One image build (design §5.7): reattaches to the build's runner or reads its result when either
 * exists, else starts it, and reports how it ended. Its subject is the build, not an environment.
 */
export function imageBuild(builder: Pick<ImageBuilder, "build">, p: JobPayloads["image_build"], ctx: StepContext): Promise<BuildEnded> {
  ctx.log({ level: "info", msg: `image build ${p.buildId} on the ${p.region} builder` });
  return builder.build(p, ctx);
}
