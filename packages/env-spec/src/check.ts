import { activeServices } from "./digest.js";
import { bindSource, envFiles, resolveHostPath, type LoadedSpec } from "./load.js";
import { referencedVars } from "./tokens.js";
import type { ComposeBuild, Finding } from "./types.js";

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

function policyLint(spec: LoadedSpec, policy: CheckPolicy): Finding[] {
  const out: Finding[] = [];
  const add = (path: string, rule: string, message: string) => {
    const feature = FEATURE_OF[rule]!;
    if (policy.allow.includes(feature)) return;
    out.push({ level: "error", rule, path, message: `${message}; the operator can allow it with projects.${spec.xenv.project}.allow: [${feature}]` });
  };
  const root = spec.root;
  const outside = (p: string): boolean => {
    if (p.startsWith("~")) return true;
    const real = spec.hostPaths[p] ?? p;
    return !(real === root || real.startsWith(root.endsWith("/") ? root : `${root}/`));
  };
  const active = new Set(activeServices(spec));

  for (const s of Object.values(spec.services)) {
    if (!active.has(s.name)) continue;
    const d = s.def;
    const p = `services.${s.name}`;
    if (d.privileged === true) add(`${p}.privileged`, "policy.privileged", "privileged containers are not allowed");
    for (const k of ["network_mode", "pid", "ipc"] as const) {
      if (d[k] === "host") add(`${p}.${k}`, "policy.host_namespace", `${k}: host shares the operator's ${k === "network_mode" ? "network" : k} namespace`);
    }
    if (Array.isArray(d.devices) && d.devices.length > 0) add(`${p}.devices`, "policy.devices", "device access is not allowed");
    for (const cap of d.cap_add ?? []) {
      const c = String(cap).toUpperCase().replace(/^CAP_/, "");
      if (!CAP_ADD_ALLOWLIST.includes(c)) add(`${p}.cap_add`, "policy.cap_add", `capability ${c} is not on the allowlist`);
    }
    (d.volumes ?? []).forEach((v, i) => {
      const src = bindSource(v);
      if (src === null) return;
      const abs = resolveHostPath(s.baseDir, src);
      const real = spec.hostPaths[abs] ?? abs;
      if (/(^|\/)docker\.sock$/.test(real) || /(^|\/)docker\.sock$/.test(src)) add(`${p}.volumes[${i}]`, "policy.docker_sock", "mounting the Docker socket gives the container control of the host");
      else if (outside(abs)) add(`${p}.volumes[${i}]`, "policy.mount_outside", `bind mount ${src} resolves outside the worktree`);
    });
    for (const f of envFiles(d)) {
      if (outside(resolveHostPath(s.baseDir, f))) add(`${p}.env_file`, "policy.env_file_outside", `env_file ${f} resolves outside the worktree`);
    }
    const ctx = (d.build as ComposeBuild | undefined)?.context;
    if (typeof ctx === "string" && !/^[a-z]+:\/\//.test(ctx) && outside(resolveHostPath(s.baseDir, ctx))) {
      add(`${p}.build.context`, "policy.context_outside", `build context ${ctx} resolves outside the worktree`);
    }
  }
  for (const t of spec.topLevelFiles) {
    if (outside(t.path)) add(t.source, "policy.file_outside", `${t.source} resolves outside the worktree`);
  }
  return out;
}
