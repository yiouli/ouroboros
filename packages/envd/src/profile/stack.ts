/**
 * What the account's stack tells its executor (design §4.2, §7.4, §13.5): the values `/etc/pixie-executor.env` holds,
 * which `pixie-executor.service` passes to envd. The six of design §4.2 name the executor and where it reports;
 * the rest are the stack's outputs, from which the hosted profile's `builders` and `registries` come (ACX-19), and
 * the release it updates from (ACX-7).
 */
import { BUILDER_AMI, BUILDER_DEFAULTS, type BuilderParams } from "../runtime/ec2/builder-params.js";
import { parseConfig, type OperatorConfig } from "../config.js";

export interface StackSettings {
  executorId: string;
  controlUrl: string;
  region: string;
  accountId: string;
  bucket: string;
  kmsKeyArn?: string;
  logGroup?: string;
  vmSubnetIds: string[];
  vmSecurityGroupId?: string;
  vmInstanceProfile?: string;
  builderInstanceProfile?: string;
  builderInstanceType?: string;
  ecrRegistry?: string;
  /** The executor's repository prefix, `pixie/<executor id>/`: the stack's cleanup deletes the repositories under it. */
  ecrPrefix?: string;
  /** The SSM parameter the stack's sweeper writes each run (design §12.5), named per executor. */
  sweeperParameter?: string;
  /** Regions the stack runs a sweeper in besides its own (the SweeperRegions parameter). */
  sweeperRegions: string[];
  release?: { url: string; version: string; identity: string };
  /** The stack's VmRegistryLogin: with `token`, no VM's role reaches the registry and the executor hands out tokens. */
  registryLogin?: "role" | "token";
  /**
   * What tenants' environments and builders may be (the Tenant… parameters). With it the executor serves tenants:
   * the organizations its control plane sends it work for.
   */
  tenants?: { instanceTypes: string[]; builderTypes: string[]; maxRootGb?: number; maxEnvs?: number };
}

/** The stack's settings from the service's environment, or null when no bucket names one (tests, --profile-dir). */
export function stackFromEnv(env: NodeJS.ProcessEnv): StackSettings | null {
  const bucket = env.PIXIE_BUCKET;
  if (!bucket) return null;
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`/etc/pixie-executor.env has PIXIE_BUCKET but no ${k}`);
    return v;
  };
  const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const opt = <K extends string>(k: K, v: string | undefined) => (v ? { [k]: v } as Record<K, string> : {});
  // The stack writes every parameter, set or empty: an empty value is a setting the stack doesn't make.
  const count = (k: string) => {
    if (!env[k]) return undefined;
    if (!/^[1-9][0-9]*$/.test(env[k]!)) throw new Error(`/etc/pixie-executor.env: ${k} must be a whole number above 0`);
    return Number(env[k]);
  };
  const together = (a: string, b: string) => {
    if (!env[a] !== !env[b]) throw new Error(`/etc/pixie-executor.env: ${a} and ${b} go together`);
    return !!env[a];
  };
  const maxRootGb = count("PIXIE_TENANT_MAX_ROOT_GB"), maxEnvs = count("PIXIE_TENANT_MAX_ENVS");
  const tenants = together("PIXIE_TENANT_INSTANCE_TYPES", "PIXIE_TENANT_BUILDER_TYPES")
    ? { instanceTypes: list(env.PIXIE_TENANT_INSTANCE_TYPES), builderTypes: list(env.PIXIE_TENANT_BUILDER_TYPES), ...(maxRootGb ? { maxRootGb } : {}), ...(maxEnvs ? { maxEnvs } : {}) }
    : undefined;
  for (const k of ["PIXIE_TENANT_MAX_ROOT_GB", "PIXIE_TENANT_MAX_ENVS"]) if (env[k] && !tenants) throw new Error(`/etc/pixie-executor.env: ${k} needs PIXIE_TENANT_INSTANCE_TYPES`);
  return {
    executorId: need("PIXIE_EXECUTOR_ID"), controlUrl: need("PIXIE_CONTROL_URL"), region: need("PIXIE_REGION"), accountId: need("PIXIE_ACCOUNT_ID"), bucket,
    ...opt("kmsKeyArn", env.PIXIE_KMS_KEY_ARN), ...opt("logGroup", env.PIXIE_LOG_GROUP),
    vmSubnetIds: list(env.PIXIE_VM_SUBNET_IDS),
    ...opt("vmSecurityGroupId", env.PIXIE_VM_SECURITY_GROUP_ID), ...opt("vmInstanceProfile", env.PIXIE_VM_INSTANCE_PROFILE),
    ...opt("builderInstanceProfile", env.PIXIE_BUILDER_INSTANCE_PROFILE), ...opt("builderInstanceType", env.PIXIE_BUILDER_INSTANCE_TYPE),
    ...opt("ecrRegistry", env.PIXIE_ECR_REGISTRY), ...opt("ecrPrefix", env.PIXIE_ECR_PREFIX), ...opt("sweeperParameter", env.PIXIE_SWEEPER_PARAMETER),
    sweeperRegions: list(env.PIXIE_SWEEPER_REGIONS),
    ...(env.PIXIE_VM_REGISTRY_LOGIN === "token" ? { registryLogin: "token" as const } : {}),
    ...(env.PIXIE_RELEASE_URL ? { release: { url: env.PIXIE_RELEASE_URL, version: env.PIXIE_RELEASE_VERSION || "latest", identity: env.PIXIE_RELEASE_IDENTITY ?? "" } } : {}),
    ...(tenants ? { tenants } : {}),
  };
}

/**
 * The hosted profile with the stack's outputs applied (design §7.4, ACX-19): `builders` and `registries` come from
 * the stack, except `abandon_days`, `pool_size` and `image_days`, which the admin sets in the profile, as each project's
 * `lifecycle.max_hold`; a project's `runtimes.ec2` gets the stack's region, VM subnets, security group and instance
 * profile where it names none. Pure: returns a new config.
 */
/**
 * Where every host of the stack's executor runs: its region, VM subnets, security group, instance profile and
 * registry. A project of an executor that serves several organizations gets exactly these.
 */
export function stackEc2(stack: StackSettings): Record<string, unknown> {
  return {
    region: stack.region, subnet_ids: stack.vmSubnetIds, security_group_id: stack.vmSecurityGroupId, instance_profile: stack.vmInstanceProfile,
    // A tenant names no image: every environment VM runs the one the builder and a self-hosted profile use.
    ami: BUILDER_AMI,
    // With tokens, the VM sets up no credential helper for its role: the executor writes its Docker a token.
    ...(stack.ecrRegistry && stack.registryLogin !== "token" ? { ecr_registries: [stack.ecrRegistry] } : {}),
  };
}

/**
 * An executor's operator profile, with its stack's settings when it has a stack. An executor serves tenants only
 * (#555): a profile that names projects is refused.
 */
export function executorProfile(cfg: OperatorConfig, stack?: StackSettings): OperatorConfig {
  if (Object.keys(cfg.projects).length) throw new Error("config: an executor serves tenants, with executor.tenants; its profile names no projects");
  return stack ? withStack(cfg, stack) : cfg;
}

export function withStack(cfg: OperatorConfig, stack: StackSettings): OperatorConfig {
  const out: OperatorConfig = structuredClone(cfg);
  // The stack's tenant settings (docs/hosted-envd-service, connected accounts): a parameter that is set
  // wins over the profile's key, and what the stack has no parameter for, a tenant's lifecycle limits, stays the
  // profile's or its defaults. With them an executor serves tenants with no profile in its bucket at all.
  if (stack.tenants) {
    const base = cfg.executor.tenants ?? parseConfig("executor:\n  tenants: { instance_types: [unset], builder_types: [unset] }\n").executor.tenants!;
    out.executor.tenants = { ...base, instanceTypes: [...stack.tenants.instanceTypes], builderTypes: [...stack.tenants.builderTypes],
      ...(stack.tenants.maxRootGb ? { maxRootGb: stack.tenants.maxRootGb } : {}) };
    if (stack.tenants.maxEnvs) out.limits.maxActiveEnvs = stack.tenants.maxEnvs;
  }
  if (stack.ecrRegistry) {
    const prefix = stack.ecrPrefix ?? "pixie/";
    out.registries = { ecr: { registry: stack.ecrRegistry, prefixes: [prefix], envPrefix: prefix, imageDays: cfg.registries.ecr.imageDays } };
  }
  const mine = cfg.builders[stack.region];
  const builder: BuilderParams = {
    region: stack.region,
    instance_type: stack.builderInstanceType ?? BUILDER_DEFAULTS.instance_type,
    // The stack's BuilderDataGb sized the kept builder's data disk; a build's VM has its root disk alone (GH-983).
    root_gb: BUILDER_DEFAULTS.root_gb,
    abandon_days: mine?.abandon_days ?? BUILDER_DEFAULTS.abandon_days,
    subnets: stack.vmSubnetIds,
    security_group: stack.vmSecurityGroupId ?? "",
    instance_profile: stack.builderInstanceProfile ?? BUILDER_DEFAULTS.instance_profile,
    ami: BUILDER_AMI,
    max_parallel_builds: mine?.max_parallel_builds ?? cfg.limits.maxParallelBuilds,
    pool_size: mine?.pool_size ?? BUILDER_DEFAULTS.pool_size,
  };
  out.builders = stack.vmSubnetIds.length && stack.vmSecurityGroupId && stack.ecrRegistry ? { [stack.region]: builder } : {};
  return out;
}
