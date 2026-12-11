/**
 * The projects of an executor that serves several organizations (docs/hosted-envd-service, the shared cluster). Such
 * an executor's profile lists no project: each organization's are made here, from the profile's `executor.tenants`,
 * the first time a job or a relay stream names one. A project is known inside the executor by its organization and
 * its name together, since two organizations may each have a `shop`; the key never leaves the executor, whose jobs,
 * host tags and reports keep the plain name the control plane uses.
 */
import { StepError, type JobPayloads } from "../protocol/jobs.js";
import type { ProjectSettings } from "../protocol/profile.js";
import type { HostSpec } from "../protocol/types.js";
import type { TenantLimits } from "../config.js";
import type { BuilderParams } from "../runtime/ec2/builder-params.js";

/** A project's name inside the executor: its organization, a dot, its name. Organization ids hold no dot. */
export const tenantKey = (tenant: string, project: string): string => `${tenant}.${project}`;

/** The key a project's secrets are kept under: its tenant key on a shared executor, its own name otherwise. */
export const secretsKey = (tenant: string | undefined, project: string): string =>
  !tenant || project.startsWith(`${tenant}.`) ? project : tenantKey(tenant, project);

/** The organization a project's key names. */
export const tenantOfKey = (key: string): string => key.slice(0, key.indexOf("."));

/** An organization's registry prefix under the executor's own: its builds push there and its VMs pull from there only. */
export const tenantImagePrefix = (executorPrefix: string, tenant: string): string => `${executorPrefix}${tenant}/`;

/** A tenant project's settings, with the plugin path the operator profile's projects carry: none. */
export type TenantProject = ProjectSettings & { plugin: string; reap: { protect: string[]; keepTag: string; stoppedOlderThanDays: number } };

export interface TenantProjectsDeps {
  /** The profile's `executor.tenants`, read each time so a changed profile takes effect. */
  limits(): TenantLimits;
  /** Where every tenant's hosts run: the stack's region, subnets, security group and instance profile. */
  ec2(): Record<string, unknown>;
}

export class TenantProjects {
  private readonly projects = new Map<string, TenantProject>();

  constructor(private readonly d: TenantProjectsDeps) {}

  /**
   * The settings of an organization's project, made on first sight. No organization chooses any of them: no plugin,
   * no external spec, no risky Compose feature allowed, and the profile's lifecycle limits.
   * They name no instance type, so the job's stands, which `hostParams` checks.
   */
  ensure(tenant: string, project: string): TenantProject {
    const key = tenantKey(tenant, project);
    let p = this.projects.get(key);
    if (!p) {
      p = {
        name: key, plugin: "", runtimes: { default: "ec2", allowed: ["ec2"], params: { ec2: { ...this.d.ec2() } } }, secrets: {}, allow: [],
        lifecycle: this.d.limits().lifecycle, reap: { protect: [], keepTag: "Keep", stoppedOlderThanDays: 7 },
      };
      this.projects.set(key, p);
    }
    return p;
  }

  get(key: string): TenantProject | undefined {
    return this.projects.get(key);
  }

  /** Drops every project of an organization, as when its account is deleted. */
  forget(tenant: string): number {
    const keys = [...this.projects.keys()].filter((k) => tenantOfKey(k) === tenant);
    for (const k of keys) this.projects.delete(k);
    return keys.length;
  }

  /**
   * The secrets an organization's project has: each name with the reference the executor resolves it by. The
   * settings object stays the same one, so whoever holds it sees the change.
   */
  setSecrets(tenant: string, project: string, refs: Record<string, string>): void {
    this.ensure(tenant, project).secrets = { ...refs };
  }

  all(): TenantProject[] {
    return [...this.projects.values()];
  }

  /**
   * A host's parameters as this executor launches it: the job's instance type and disk when the profile allows them,
   * the first listed type when the job names none, and the stack's network whatever the job says.
   */
  hostParams(asked: Record<string, unknown>): Record<string, unknown> {
    const limits = this.d.limits();
    const type = asked.instance_type === undefined ? limits.instanceTypes[0]! : String(asked.instance_type);
    if (!limits.instanceTypes.includes(type)) {
      throw new StepError({ code: "policy", message: `${type} isn't one of executor.tenants.instance_types (${limits.instanceTypes.join(", ")})`, retryable: false });
    }
    const root = asked.root_gb;
    if (root !== undefined && (typeof root !== "number" || root > limits.maxRootGb)) {
      throw new StepError({ code: "policy", message: `a disk of ${String(root)} GB is over executor.tenants.max_root_gb (${limits.maxRootGb})`, retryable: false });
    }
    // Standard credits: a burstable VM slows down once its CPU credits are spent, where the type's default would
    // bill the excess to the service's account for as long as someone's loop ran.
    return { ...asked, ...this.d.ec2(), instance_type: type, cpu_credits: "standard" };
  }

  /**
   * An organization's builder VMs, as this executor launches them: the profile's builder with the job's type and disk,
   * when the profile allows them, and the first listed type when the job names none.
   */
  builderParams(base: BuilderParams, asked: JobPayloads["image_build"]["builderParams"]): BuilderParams {
    const limits = this.d.limits();
    const type = asked?.instance_type ?? limits.builderTypes[0]!;
    if (!limits.builderTypes.includes(type)) {
      throw new StepError({ code: "policy", message: `${type} isn't one of executor.tenants.builder_types (${limits.builderTypes.join(", ")})`, retryable: false });
    }
    const root = asked?.root_gb;
    if (root !== undefined && root > limits.maxRootGb) {
      throw new StepError({ code: "policy", message: `a disk of ${root} GB is over executor.tenants.max_root_gb (${limits.maxRootGb})`, retryable: false });
    }
    return { ...base, instance_type: type, ...(root !== undefined ? { root_gb: root } : {}) };
  }

  /** Refuses a build that would push outside its organization's registry prefix. */
  checkPush(executorPrefix: string, tenant: string, repo: string): void {
    const own = tenantImagePrefix(executorPrefix, tenant);
    if (!repo.startsWith(own)) throw new StepError({ code: "policy", message: `this organization's builds may push only under ${own}, not to ${repo}`, retryable: false });
  }
}

/** The part of a job's payload the executor sets for itself before it works on the job. */
export interface ExecutorOwned {
  /** A provision's host. */
  host?: Pick<HostSpec, "params" | "tags">;
  /** A wake's host, when it restores the env from the sweeper's snapshot (design §12.5, Restore). */
  restore?: Pick<HostSpec, "params" | "tags">;
}

/**
 * A job's host, a provision's or a restoring wake's, as this executor launches it, whatever the control plane's
 * payload says (design §14.1): the job's size within the profile's lists and the stack's network. The host carries
 * this executor's id and the organization's, which the account sweeper, the reap scan and the hold renewal find it by.
 */
export function executorHostSettings(p: ExecutorOwned, o: { executorId: string; tenant?: string; tenants: TenantProjects }): void {
  for (const host of [p.host, p.restore]) {
    if (!host) continue;
    host.params = o.tenants.hostParams(host.params ?? {});
    host.tags = { ...(host.tags ?? {}), "pixie:machine": o.executorId, ...(o.tenant ? { "pixie:tenant": o.tenant } : {}) };
  }
}
