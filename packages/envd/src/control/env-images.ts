/**
 * I4 ImageRecords, self-hosted (design §5.4, §5.7): an environment's build step reaches the image API's
 * records through these in-process calls, with the environment recorded as a waiter on each build it
 * asked for. Two environments needing one image join one build; env_down drops a waiter, and the last
 * waiter's release cancels the build.
 */
import { defaultKey, type BuildRecord, type BuildRequest, type ResolvedImage } from "../protocol/images.js";
import { IpcError } from "../protocol/ipc.js";
import type { ImageRecords } from "../protocol/jobs.js";
import type { TokenScope } from "../protocol/tokens.js";
import type { ImageService } from "./images.js";
import type { BuildRow, Store } from "./store.js";

/** How an environment appears in a build's waiters. */
export const waiterOf = (envId: string): string => `env:${envId}`;
/** The environment a waiter is, or null for anyone else. */
export const envOfWaiter = (waiter: string): string | null => (waiter.startsWith("env:") ? waiter.slice(4) : null);

/** The executor's own calls: an environment's build step, never a token holder. */
const EXECUTOR: TokenScope = { principal: "envd:executor", envs: "all", verbs: "admin" };

export class EnvImageRecords implements ImageRecords {
  constructor(private readonly deps: { images: ImageService; store: Store }) {}

  async resolve(envId: string, images: { repo: string; tag: string }[]): Promise<ResolvedImage[]> {
    const env = await this.env(envId);
    return (await this.deps.images.resolve(await this.scope(envId), { project: env.project, images })).images;
  }

  async request(envId: string, _generation: number, req: BuildRequest): Promise<BuildRecord> {
    const key = req.key ?? defaultKey(req.output);
    const live = key ? await this.live(req.project, key) : undefined;
    if (live) return this.join(envId, live);
    try {
      return await this.deps.images.build(await this.scope(envId), { ...req, waitSeconds: 0 }, () => {});
    } catch (e) {
      // Another environment queued the same tag in the meantime, from a tree that differs outside this service's inputs.
      const raced = key ? await this.live(req.project, key) : undefined;
      if (raced && e instanceof IpcError && e.code === "invalid") return this.join(envId, raced);
      throw e;
    }
  }

  wait(buildId: string, timeoutSeconds: number): Promise<BuildRecord> {
    return this.deps.images.wait(EXECUTOR, buildId, timeoutSeconds, () => {});
  }

  async release(envId: string, buildId?: string): Promise<void> {
    // An env this store doesn't hold, such as another organization's, is refused rather than released of nothing.
    await this.env(envId);
    const me = waiterOf(envId);
    const rows = (await this.deps.store.listBuilds()).filter((b) => b.state !== "done" && b.waiters.includes(me) && (!buildId || b.id === buildId));
    for (const b of rows) {
      const waiters = b.waiters.filter((w) => w !== me);
      await this.deps.store.updateBuild(b.id, { waiters });
      if (!waiters.length) await this.deps.images.cancel(EXECUTOR, b.id, "env_down");
    }
  }

  private async join(envId: string, row: BuildRow): Promise<BuildRecord> {
    const me = waiterOf(envId);
    if (!row.waiters.includes(me)) await this.deps.store.updateBuild(row.id, { waiters: [...row.waiters, me] });
    return { ...(await this.deps.images.status(EXECUTOR, row.id)), joined: true };
  }

  private async live(project: string, key: string): Promise<BuildRow | undefined> {
    return (await this.deps.store.listBuilds({ project })).find((b) => b.state !== "done" && b.key === key);
  }

  private async env(envId: string) {
    const env = await this.deps.store.getEnv(envId);
    if (!env) throw new IpcError("not_found", `no env ${envId}`);
    return env;
  }

  private async scope(envId: string): Promise<TokenScope> {
    return { principal: waiterOf(envId), project: (await this.env(envId)).project, envs: [envId], verbs: "admin" };
  }
}
