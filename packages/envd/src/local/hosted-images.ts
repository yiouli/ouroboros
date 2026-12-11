/**
 * Hosted image builds from this machine (design §13.1, §5.5): a build request's content (its inline files and args)
 * reaches the account executor through the relay, I5 pushBuildRequest keyed by its request hash, before I12 asks the
 * control plane to queue the build, with only the request's content-free form and its hash. A request the relay
 * couldn't deliver is never queued.
 */
import type { ControlApi } from "../protocol/control.js";
import { contentFree, requestHash, withoutLocalRepos, type BuildRequest } from "../protocol/images.js";

export type PushBuildRequest = (project: string, requestHash: string, request: BuildRequest) => Promise<unknown>;

export function relayingBuildRequests<C extends Pick<ControlApi, "image">>(control: C, push: PushBuildRequest): C {
  const out = Object.create(control) as C;
  out.image = async (scope, method, params, progress) => {
    if (method === "image.build") {
      const { waitSeconds, requestHash: _ignored, ...request } = params as BuildRequest & { waitSeconds?: number; requestHash?: string };
      const hash = requestHash(request);
      // This machine's paths mean nothing on the executor, which refuses a relayed request that names one.
      await push(request.project, hash, withoutLocalRepos(request));
      // I12 carries the request without its content, and the hash the executor checks the relayed request against.
      return control.image(scope, method, { ...contentFree(request), ...(waitSeconds !== undefined ? { waitSeconds } : {}), requestHash: hash }, progress);
    }
    return control.image(scope, method, params, progress);
  };
  return out;
}
