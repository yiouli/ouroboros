/**
 * I7 Builder (design §5.7): decides which of an environment's images need building, and builds each one
 * once through the image API, never on the environment's host. A built service is pinned by digest to
 * what the registry holds, or, on the local builder, to the image it loaded.
 */
import { posix } from "node:path";
import type { BuildInput, CompiledEnv, ImagePin } from "@pixie/env-spec";
import type { BuildRecord, BuildRequest, ContextSource, ResolvedImage } from "../protocol/images.js";
import { IpcError } from "../protocol/ipc.js";
import { jobError, type ImageRecords } from "../protocol/jobs.js";
import type { StepPayloads } from "./inputs.js";
import type { StepContext } from "../runtime/types.js";

export type PlanReason = "missing" | "digest_changed" | "forced" | "present";

export interface BuildPlan {
  services: { name: string; imageRef: string; needed: boolean; reason: PlanReason }[];
}

/** What a service runs after the build step: its tag, the digest, the pinned image and how the plan got it. */
export interface BuiltImage extends ImagePin { imageRef: string; imageId: string; reason: PlanReason; buildId?: string }
export interface BuildResult { images: Record<string, BuiltImage>; seconds: number }

/** The env's tree in its worktree, cut into the subtrees a build context names. */
export interface Trees { subtree(worktree: string, treeId: string, path: string): Promise<string> }

/** A build's deadline, counted from its start (design §5.7). */
const BUILD_DEADLINE_S = 3600;
/** How long one wait for a build blocks before the step heartbeats its own lease. */
const WAIT_SLICE_S = 15;
/** The named context a Dockerfile outside its build context comes from. */
const DOCKERFILE_CONTEXT = "pixie-dockerfile";

export class ImageApiBuilder {
  constructor(private readonly deps: { records: ImageRecords; trees: Trees }) {}

  /** Pure: compares each built service's digest-tagged ref with what the image API resolved. */
  plan(compiled: CompiledEnv, resolved: ResolvedImage[], force: string[], previous: Record<string, string> = {}): BuildPlan {
    const forced = new Set(force);
    // Forcing a service that reuses another's image forces the source.
    for (const b of compiled.builds) if (b.shareWith && forced.has(b.service)) forced.add(b.shareWith);
    const services: BuildPlan["services"] = [];
    for (const b of compiled.builds) {
      if (b.shareWith) continue;
      const imageRef = compiled.images[b.service]!;
      const r = resolved.find((x) => `${x.repo}:${x.tag}` === imageRef);
      const was = previous[b.service];
      const reason: PlanReason = forced.has(b.service) ? "forced" : r?.state === "present" ? "present" : was && was !== imageRef ? "digest_changed" : "missing";
      services.push({ name: b.service, imageRef, needed: reason !== "present", reason });
    }
    return { services };
  }

  /** Refuses, naming the service, what no builder may run (design §5.7 Compose translation). */
  check(compiled: CompiledEnv, held: StepPayloads["build"]["held"]): void {
    const refuse = (svc: string, m: string, fix: string) => {
      throw jobError("policy", `service ${svc}: ${m}`, { retryable: false, needsHuman: fix });
    };
    const project = compiled.project;
    for (const b of compiled.builds) {
      if (b.shareWith) continue;
      if (b.network === "host") refuse(b.service, "build.network: host is refused, because host networking would reach the builder's credentials endpoint and ports", "use a build-time service for what the build needs to reach");
      for (const s of b.secrets ?? []) {
        if (!held.secrets.includes(s.source)) refuse(b.service, `build secret ${s.source} isn't one projects.${project}.secrets holds`, `add ${s.source} under projects.${project}.secrets in ~/.pixie-env/config.yaml`);
      }
      if (b.ssh?.length && !held.buildSshKey) refuse(b.service, `build.ssh needs projects.${project}.build_ssh_key, an operator-held deploy key`, `set projects.${project}.build_ssh_key in ~/.pixie-env/config.yaml`);
      for (const [n, v] of Object.entries(b.namedContexts ?? {})) {
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) refuse(b.service, `additional_contexts.${n} is ${v}; a named context must be a path in the repository`, "copy what it needs into the repository, or build it as an image the Dockerfile names");
      }
    }
  }

  /** Plans, resolves, requests each absent image once, and waits, heartbeating the step's lease (design §5.7 The build step). */
  async build(p: StepPayloads["build"], envId: string, generation: number, ctx: StepContext): Promise<{ plan: BuildPlan; result: BuildResult }> {
    const started = ctx.now();
    const compiled = p.compiled;
    this.check(compiled, p.held);
    const refs = compiled.builds.filter((b) => !b.shareWith).map((b) => splitRef(compiled.images[b.service]!));
    const resolved = await policy(() => this.deps.records.resolve(envId, refs));
    const plan = this.plan(compiled, resolved, p.force, p.previous);
    const needed = plan.services.filter((s) => s.needed);
    ctx.log({ level: "info", msg: needed.length ? `build plan: ${needed.map((x) => `${x.name} (${x.reason})`).join(", ")}` : "build plan: nothing to build" });

    const records = new Map<string, BuildRecord>();
    for (const s of needed) {
      const input = compiled.builds.find((b) => b.service === s.name)!;
      const req = await this.requestFor(p, input, s.imageRef, s.reason === "forced");
      const rec = await policy(() => this.deps.records.request(envId, generation, req));
      ctx.log({ level: "info", msg: `${s.name}: ${rec.joined ? "joined" : "queued"} build ${rec.buildId}` });
      records.set(s.name, rec);
    }
    await Promise.all([...records].map(async ([name, rec]) => records.set(name, await this.waitFor(rec, ctx))));
    for (const [name, rec] of records) {
      if (rec.outcome === "built") continue;
      const what = `the build of ${name} (${rec.buildId}) ended ${rec.outcome}/${rec.reason}${rec.detail ? `: ${rec.detail}` : ""}`;
      throw rec.outcome === "failed" ? jobError("build_failed", what, { retryable: false }) : jobError("internal", what, { retryable: rec.outcome === "infrastructure" });
    }

    const local = p.builder.region === "local";
    const byName: Record<string, BuiltImage> = {};
    for (const s of plan.services) {
      const rec = records.get(s.name);
      const r = resolved.find((x) => `${x.repo}:${x.tag}` === s.imageRef);
      const digest = rec?.manifestDigest ?? r?.manifestDigest;
      const ref = rec?.ref ?? r?.ref;
      if (!digest || !ref) throw jobError("internal", `the image API returned no digest for ${s.name} (${s.imageRef})`);
      byName[s.name] = {
        imageRef: s.imageRef, imageId: digest, image: local ? s.imageRef : ref, pull: local ? "never" : "missing", reason: s.reason,
        ...(rec ? { buildId: rec.buildId } : {}),
      };
    }
    const images: Record<string, BuiltImage> = {};
    for (const b of compiled.builds) images[b.service] = { ...byName[b.shareWith ?? b.service]!, imageRef: compiled.images[b.service]! };
    return { plan, result: { images, seconds: (ctx.now() - started) / 1000 } };
  }

  /** env_down: the env stops waiting on its builds, and a build no one else waits on is cancelled. */
  release(envId: string): Promise<void> {
    return this.deps.records.release(envId);
  }

  /** Waits for one build; env_down's cancel ends the wait at once, and leaves the build to its other waiters. */
  private async waitFor(rec: BuildRecord, ctx: StepContext): Promise<BuildRecord> {
    const aborted = new Promise<never>((_, reject) => {
      if (ctx.signal.aborted) reject(ctx.signal.reason);
      ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
    });
    aborted.catch(() => {});
    while (rec.state !== "done") {
      await ctx.heartbeat();
      const id = rec.buildId;
      rec = await Promise.race([policy(() => this.deps.records.wait(id, WAIT_SLICE_S)), aborted]);
    }
    return rec;
  }

  /** One request per absent image, with its context as a git subtree of the env's tree (design §5.7, §9.4). */
  private async requestFor(p: StepPayloads["build"], b: BuildInput, imageRef: string, force: boolean): Promise<BuildRequest> {
    const { worktree, treeId } = p.source;
    const git = async (path: string): Promise<ContextSource> => ({ git: { tree: await this.deps.trees.subtree(worktree, treeId, path), localRepo: worktree } });
    const namedContexts: Record<string, ContextSource> = {};
    for (const [n, path] of Object.entries(b.namedContexts ?? {})) namedContexts[n] = await git(path);
    const rel = posix.relative(b.context === "." ? "" : b.context, b.dockerfile);
    let dockerfile: BuildRequest["dockerfile"] = { path: rel };
    if (rel.startsWith("..")) {
      namedContexts[DOCKERFILE_CONTEXT] = await git(posix.dirname(b.dockerfile));
      dockerfile = { context: DOCKERFILE_CONTEXT, path: posix.basename(b.dockerfile) };
    }
    const { repo, tag } = splitRef(imageRef);
    const local = p.builder.region === "local";
    return {
      // The env's project as its control plane and operator profile know it: a spec's own name (project: in
      // compose.env.yaml) can differ from it, as a hosted project named after its repository does.
      project: p.project,
      output: local ? { load: { ref: imageRef } } : { push: { repo, tag } },
      region: p.builder.region,
      context: await git(b.context),
      ...(Object.keys(namedContexts).length ? { namedContexts } : {}),
      dockerfile,
      ...(b.target ? { target: b.target } : {}),
      ...(Object.keys(b.args).length ? { args: b.args } : {}),
      network: b.network === "none" ? "none" : "egress",
      ...(b.secrets?.length ? { secrets: b.secrets.map((s) => ({ id: s.id, ref: s.source })) } : {}),
      ...(b.ssh?.length ? { ssh: b.ssh.map((id) => ({ id, keyRef: "build_ssh_key" })) } : {}),
      ...(b.extraHosts && Object.keys(b.extraHosts).length ? { extraHosts: b.extraHosts } : {}),
      deadlineSeconds: BUILD_DEADLINE_S,
      ...(force ? { force: true } : {}),
    };
  }
}

/** The image API's refusals are the operator profile's to fix, so they fail the job as policy. */
async function policy<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof IpcError && (e.code === "invalid" || e.code === "forbidden" || e.code === "not_found")) {
      throw jobError("policy", e.message, { retryable: false, needsHuman: e.message });
    }
    throw e;
  }
}

function splitRef(ref: string): { repo: string; tag: string } {
  const i = ref.lastIndexOf(":");
  return { repo: ref.slice(0, i), tag: ref.slice(i + 1) };
}
