import { activeServices } from "./digest.js";
import { bindSource, envFiles, resolveHostPath, volumeDevice, withExtended, type LoadedSpec } from "./load.js";
import { referencedVars } from "./tokens.js";
import type { ComposeBuild, ComposeService, Finding } from "./types.js";

/** Capabilities a stack may add without the operator allowing `cap_add`. */
export const CAP_ADD_ALLOWLIST = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL", "NET_BIND_SERVICE", "SETGID", "SETUID", "SYS_NICE"];

/** The Compose features the policy lint refuses unless the operator config's `projects.<p>.allow` names them. */
export const POLICY_FEATURES = ["privileged", "host_namespaces", "docker_sock", "devices", "cap_add", "outside_mounts"] as const;
export type PolicyFeature = (typeof POLICY_FEATURES)[number];

/** What the operator allows this project (spec-reference.md, `projects.<name>.allow`). */
export interface CheckPolicy {
  allow: readonly PolicyFeature[];
}

/**
 * Schema validation, cross-reference checks and the policy lint (design §14.3). Each feature the lint
 * refuses lets a container reach its host, on local Docker and on a VM alike, so it is an error on
 * every runtime unless `policy.allow` names it.
 */
export function check(spec: LoadedSpec, policy: CheckPolicy): Finding[] {
  return [...spec.findings, ...references(spec), ...policyLint(spec, policy)];
}

export function hasErrors(findings: Finding[]): boolean {
  return findings.some((f) => f.level === "error");
}

function references(spec: LoadedSpec): Finding[] {
  const out: Finding[] = [];
  const x = spec.xenv;
  const svc = new Set(Object.keys(spec.services));
  const err = (path: string, rule: string, message: string) => out.push({ level: "error", rule, path, message });
  const needSvc = (name: string, path: string) => {
    if (name && !svc.has(name)) err(path, "ref.service", `no compose service named ${name}`);
  };

  for (const [r, e] of Object.entries(x.expose)) {
    needSvc(e.service, `x-env.expose.${r}.service`);
    if (e.mode === "port") out.push({ level: "warning", rule: "expose.mode_port", path: `x-env.expose.${r}.mode`, message: "mode: port is not implemented in phase 1; the route uses subdomain mode" });
  }
  for (const [s, b] of Object.entries(x.build)) {
    needSvc(s, `x-env.build.${s}`);
    if (svc.has(s) && !spec.services[s]!.def.build) err(`x-env.build.${s}`, "ref.build", `service ${s} has no build section`);
    if (b.shareWith) {
      needSvc(b.shareWith, `x-env.build.${s}.share_with`);
      const mine = spec.services[s]?.def.build as ComposeBuild | undefined;
      const theirs = spec.services[b.shareWith]?.def.build as ComposeBuild | undefined;
      const key = (x?: ComposeBuild) => JSON.stringify([x?.context ?? ".", x?.dockerfile ?? "Dockerfile", x?.target ?? ""]);
      if (mine && theirs && key(mine) !== key(theirs)) {
        out.push({ level: "warning", rule: "build.share_with_mismatch", path: `x-env.build.${s}.share_with`, message: `${s} and ${b.shareWith} have different build context, Dockerfile or target; ${s} will run ${b.shareWith}'s image` });
      }
    }
  }
  for (const [n, d] of Object.entries(x.data)) {
    if (d.migrateService) needSvc(d.migrateService, `x-env.data.${n}.migrate_service`);
    if (d.server) needSvc(d.server, `x-env.data.${n}.server`);
    d.seed.forEach((c, i) => needSvc(c.service, `x-env.data.${n}.seed[${i}]`));
  }
  for (const [n, c] of Object.entries(x.cloud)) needSvc(c.service, `x-env.cloud.${n}.service`);
  for (const [n, s] of Object.entries(x.secrets)) s.targets.forEach((t, i) => needSvc(t, `x-env.secrets.${n}.target[${i}]`));
  x.hooks.afterUp.forEach((c, i) => needSvc(c.service, `x-env.hooks.after_up[${i}]`));
  x.ready.completed.forEach((s, i) => needSvc(s, `x-env.ready.completed[${i}]`));
  x.ready.healthy.forEach((s, i) => needSvc(s, `x-env.ready.healthy[${i}]`));
  x.ready.probes.forEach((p, i) => {
    const r = x.expose[p.route];
    if (!r) err(`x-env.ready.probes[${i}].route`, "ref.route", `no exposed route named ${p.route}`);
    else if (r.kind !== "http") err(`x-env.ready.probes[${i}].route`, "ref.route", `probes need an http route; ${p.route} is ${r.kind}`);
  });
  if (x.verify.dbDiff) needSvc(x.verify.dbDiff.service, "x-env.verify.db_diff.service");
  for (const [n, s] of Object.entries(x.verify.scenarios)) {
    const p = `x-env.verify.scenarios.${n}`;
    if (s.service) needSvc(s.service, `${p}.service`);
    s.requests?.forEach((q, i) => { if (!x.expose[q.route]) err(`${p}.requests[${i}].route`, "ref.route", `no exposed route named ${q.route}`); });
    s.expect.forEach((e, i) => {
      if (e.kind === "http" && !x.expose[e.route]) err(`${p}.expect[${i}].route`, "ref.route", `no exposed route named ${e.route}`);
      if (e.kind === "sql" && e.service) needSvc(e.service, `${p}.expect[${i}].service`);
    });
  }

  // Secrets must never reach image layers (T8).
  const secretNames = new Set(Object.keys(x.secrets));
  for (const s of Object.values(spec.services)) {
    const args = ((s.def.build as ComposeBuild | undefined)?.args ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(args)) {
      const refs = [k, ...referencedVars(String(v ?? ""))].filter((n) => secretNames.has(n));
      for (const n of new Set(refs)) err(`services.${s.name}.build.args.${k}`, "secret.build_arg", `secret ${n} is used as a build arg; build args end up in image layers`);
    }
  }
  return out;
}

const FEATURE_OF: Record<string, PolicyFeature> = {
  "policy.privileged": "privileged", "policy.host_namespace": "host_namespaces", "policy.docker_sock": "docker_sock",
  "policy.devices": "devices", "policy.cap_add": "cap_add", "policy.mount_outside": "outside_mounts",
  "policy.env_file_outside": "outside_mounts", "policy.context_outside": "outside_mounts", "policy.file_outside": "outside_mounts",
};

/** The parts of a Compose model the policy lint reads, from the written files or from `docker compose config`. */
export interface PolicyModel {
  project: string;
  /** What relative top-level paths, such as a volume's `driver_opts.device`, resolve against. */
  root: string;
  services: { name: string; def: Record<string, unknown>; baseDir: string }[];
  /** Top-level named volumes. */
  volumes: Record<string, Record<string, unknown>>;
  /** Top-level `secrets` and `configs` file sources, absolute. */
  files: { path: string; source: string }[];
}

interface PathRule {
  /** An absolute host path, or one starting with `~`, as written. */
  outside(abs: string): boolean;
  /** The real path behind an absolute one, after symlinks, as far as is known. */
  real(abs: string): string;
}

/** Namespace fields that share the host's when set to `host`; the first three may also join another container. */
const NAMESPACES = ["network_mode", "pid", "ipc", "uts", "userns_mode", "cgroup"] as const;
const JOINS = new Set(["network_mode", "pid", "ipc"]);
/** `security_opt` entries that turn confinement off. */
const UNCONFINED = /^(seccomp[=:]unconfined|apparmor[=:]unconfined|label[=:]disable|systempaths[=:]unconfined)$/i;

/**
 * The boundary rules (design §14.3), on any model: each finding names the feature that allows it. The same rules
 * run on the written files before compiling and on Compose's rendered model before every `up`.
 */
export function policyRules(m: PolicyModel, policy: CheckPolicy, paths: PathRule): Finding[] {
  const out: Finding[] = [];
  const add = (path: string, rule: string, message: string) => {
    const feature = FEATURE_OF[rule]!;
    if (policy.allow.includes(feature)) return;
    out.push({ level: "error", rule, path, message: `${message}; the operator can allow it with projects.${m.project}.allow: [${feature}]` });
  };
  for (const s of m.services) {
    const d = s.def;
    const p = `services.${s.name}`;
    if (d.privileged === true || d.privileged === "true") add(`${p}.privileged`, "policy.privileged", "privileged containers are not allowed");
    for (const opt of asList(d.security_opt)) {
      if (UNCONFINED.test(String(opt).trim())) add(`${p}.security_opt`, "policy.privileged", `security_opt ${String(opt)} turns off the container's confinement`);
    }
    for (const k of NAMESPACES) {
      const v = d[k];
      if (v === "host") add(`${p}.${k}`, "policy.host_namespace", `${k}: host shares the operator's ${k === "network_mode" ? "network" : k} namespace`);
      else if (JOINS.has(k) && typeof v === "string" && v.startsWith("container:")) add(`${p}.${k}`, "policy.host_namespace", `${k}: ${v} joins a container outside the stack`);
    }
    if (asList(d.devices).length > 0) add(`${p}.devices`, "policy.devices", "device access is not allowed");
    for (const cap of asList(d.cap_add)) {
      const c = String(cap).toUpperCase().replace(/^CAP_/, "");
      if (!CAP_ADD_ALLOWLIST.includes(c)) add(`${p}.cap_add`, "policy.cap_add", `capability ${c} is not on the allowlist`);
    }
    for (const v of asList(d.volumes_from)) {
      if (String(v).startsWith("container:")) add(`${p}.volumes_from`, "policy.mount_outside", `volumes_from ${String(v)} mounts a container outside the stack`);
    }
    asList(d.volumes).forEach((v, i) => {
      const src = bindSource(v);
      if (src === null) return;
      const abs = resolveHostPath(s.baseDir, src);
      const real = paths.real(abs);
      if (/(^|\/)docker\.sock$/.test(real) || /(^|\/)docker\.sock$/.test(src)) add(`${p}.volumes[${i}]`, "policy.docker_sock", "mounting the Docker socket gives the container control of the host");
      else if (paths.outside(abs)) add(`${p}.volumes[${i}]`, "policy.mount_outside", `bind mount ${src} resolves outside the worktree`);
    });
    for (const f of envFiles(d as ComposeService)) {
      if (paths.outside(resolveHostPath(s.baseDir, f))) add(`${p}.env_file`, "policy.env_file_outside", `env_file ${f} resolves outside the worktree`);
    }
    const ctx = (d.build as ComposeBuild | undefined)?.context;
    if (typeof ctx === "string" && !/^[a-z]+:\/\//.test(ctx) && paths.outside(resolveHostPath(s.baseDir, ctx))) {
      add(`${p}.build.context`, "policy.context_outside", `build context ${ctx} resolves outside the worktree`);
    }
  }
  for (const [name, v] of Object.entries(m.volumes)) {
    if (v.external === true || (typeof v.external === "object" && v.external !== null)) add(`volumes.${name}.external`, "policy.mount_outside", `volume ${name} is external: it names a volume outside the stack`);
    if (typeof v.driver === "string" && v.driver !== "local") add(`volumes.${name}.driver`, "policy.mount_outside", `volume ${name} uses the ${v.driver} driver; only local volumes stay inside the stack`);
    const device = volumeDevice(v);
    if (device !== null && paths.outside(resolveHostPath(m.root, device))) add(`volumes.${name}.driver_opts`, "policy.mount_outside", `volume ${name} binds ${device}, outside the worktree`);
  }
  for (const t of m.files) {
    if (paths.outside(t.path)) add(t.source, "policy.file_outside", `${t.source} resolves outside the worktree`);
  }
  return out;
}

/** A `$` that Compose would fill in: `${…}` or `$NAME`, but not the `$$` escape. */
function interpolates(v: unknown): boolean {
  if (typeof v === "string") return /\$(\{|[A-Za-z_])/.test(v.replace(/\$\$/g, ""));
  if (Array.isArray(v)) return v.some(interpolates);
  if (v && typeof v === "object") return Object.values(v).some(interpolates);
  return false;
}

/** The fields whose value decides what a service can reach on its host. */
const BOUNDARY_FIELDS = ["extends", "privileged", "security_opt", ...NAMESPACES, "devices", "cap_add", "volumes", "volumes_from", "env_file"] as const;

/**
 * The written files: every field the rules read must be a literal, because Compose fills in `${…}` after this check
 * reads the text; whatever the operator allows, a value must not change between the check and the run.
 */
function policyLint(spec: LoadedSpec, policy: CheckPolicy): Finding[] {
  const out: Finding[] = [];
  const literal = (path: string, v: unknown) => {
    if (interpolates(v)) out.push({ level: "error", rule: "policy.interpolated", path, message: `${path} uses \${…}; fields that decide what a container can reach on its host must be literal, since Compose fills them in after the policy lint reads them` });
  };
  const root = spec.root;
  const active = new Set(activeServices(spec));
  const services = Object.values(spec.services).filter((s) => active.has(s.name)).map((s) => ({ ...s, def: withExtended(s) }));
  for (const s of services) {
    for (const k of BOUNDARY_FIELDS) if (s.def[k as keyof ComposeService] !== undefined) literal(`services.${s.name}.${k}`, s.def[k as keyof ComposeService]);
    const ctx = (s.def.build as ComposeBuild | undefined)?.context;
    if (ctx !== undefined) literal(`services.${s.name}.build.context`, ctx);
  }
  for (const [name, v] of Object.entries(spec.topLevelVolumes)) for (const k of ["driver", "driver_opts", "external"]) if (v[k] !== undefined) literal(`volumes.${name}.${k}`, v[k]);
  for (const t of spec.topLevelFiles) literal(t.source, t.path);
  if (out.length) return out;
  return policyRules(
    { project: spec.xenv.project, root, services: services.map((s) => ({ name: s.name, def: s.def as Record<string, unknown>, baseDir: s.baseDir })), volumes: spec.topLevelVolumes, files: spec.topLevelFiles },
    policy,
    {
      real: (abs) => spec.hostPaths[abs] ?? abs,
      outside: (p) => {
        if (p.startsWith("~")) return true;
        const real = spec.hostPaths[p] ?? p;
        return !(real === root || real.startsWith(root.endsWith("/") ? root : `${root}/`));
      },
    },
  );
}

/**
 * The rendered model (design §14.3): `docker compose <compiled args> config --format json`, run where the stack runs
 * with the environment `up` gets. Paths are absolute; the worktree and the compiled dir, which holds the staged
 * secrets, are inside.
 */
export function checkRendered(model: unknown, o: { project: string; root: string; compiledDir: string; allow: readonly PolicyFeature[]; realPaths?: Record<string, string> }): Finding[] {
  const doc = (model && typeof model === "object" ? model : {}) as Record<string, unknown>;
  const map = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, Record<string, unknown>> : {});
  const files: PolicyModel["files"] = [];
  for (const section of ["secrets", "configs"]) {
    for (const [name, v] of Object.entries(map(doc[section]))) if (typeof v.file === "string") files.push({ path: v.file, source: `${section}.${name}.file` });
  }
  const under = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
  // Compose leaves a symlinked bind source as written, and mounts what it points to: compare real paths.
  const real = (abs: string) => o.realPaths?.[abs] ?? abs;
  return policyRules(
    { project: o.project, root: o.root, services: Object.entries(map(doc.services)).map(([name, def]) => ({ name, def, baseDir: o.root })), volumes: map(doc.volumes), files },
    { allow: o.allow },
    { real, outside: (p) => p.startsWith("~") || !(under(real(p), real(o.root)) || under(real(p), real(o.compiledDir))) },
  );
}

/** The host paths a rendered model mounts or reads, with the dirs they are judged against: what to resolve on the host. */
export function renderedHostPaths(model: unknown, dirs: string[]): string[] {
  const doc = (model && typeof model === "object" ? model : {}) as Record<string, unknown>;
  const map = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, Record<string, unknown>> : {});
  const out = new Set(dirs);
  for (const def of Object.values(map(doc.services))) {
    for (const v of Array.isArray(def.volumes) ? def.volumes : []) {
      const src = bindSource(v);
      if (src && src.startsWith("/")) out.add(src);
    }
  }
  for (const v of Object.values(map(doc.volumes))) {
    const device = volumeDevice(v);
    if (device?.startsWith("/")) out.add(device);
  }
  for (const section of ["secrets", "configs"]) for (const v of Object.values(map(doc[section]))) if (typeof v.file === "string" && v.file.startsWith("/")) out.add(v.file);
  return [...out];
}

function asList(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
}
