import { createHash } from "node:crypto";
import { posix } from "node:path";
import { Document, type Node as YamlNode } from "yaml";
import { activeServices, buildInputs, imageRef } from "./digest.js";
import type { LoadedSpec } from "./load.js";
import { formatVars, hostAliases, publicHost, routeHost, routeUrl, tokenVars } from "./tokens.js";
import type { BuildInput, CompileContext, CompiledEnv, CompiledRoute, CompiledSecret, CompiledSummary } from "./types.js";

/** The edge proxy image, pinned by digest (design §9.2): the multi-arch index of caddy:2.8.4-alpine. From Amazon's copy of the official
 * images, because Docker Hub gives all of the hosted service 100 signed-out downloads an hour, and every new environment takes one. */
export const EDGE_IMAGE = "public.ecr.aws/docker/library/caddy:2.8.4-alpine@sha256:af32e97399febea808609119bb21544d0265c58a02836576e32a2d082c262c17";
export const EDGE_SERVICE = "pixie-edge";
/** The gateway's default port. The edge listens on the gateway's port, so a URL works unchanged inside the env. */
export const EDGE_PORT = 7480;

/** File names under `paths.compiledDir`. */
export const COMPILED_FILES = {
  overlay: "compose.pixie.yaml",
  spec: "spec.compose.yaml",
  vars: "env.vars",
  caddyfile: "edge.Caddyfile",
} as const;

export type TokenContext = Pick<CompileContext, "slug" | "gateway" | "dataOutputs" | "public">;

/** Every token in env.vars. */
export function compileVars(spec: LoadedSpec, ctx: TokenContext): Record<string, string> {
  return tokenVars({
    slug: ctx.slug, gateway: ctx.gateway, routes: httpRoutes(spec), dataOutputs: ctx.dataOutputs,
    // Addresses only in a project that names pixie.ai; the variables are empty otherwise.
    publicRoutes: Object.entries(spec.xenv.expose).filter(([, e]) => e.public).map(([n]) => n), public: spec.xenv.public.provider === "pixie" ? ctx.public : undefined,
  });
}

/** Build inputs for `computeDigests`, before `compile`. */
export function planBuilds(spec: LoadedSpec, ctx: TokenContext): BuildInput[] {
  return buildInputs(spec, compileVars(spec, ctx));
}

/**
 * Compiles a loaded spec into everything the executor needs (design §5.3, §6.1). Never rewrites the
 * customer's compose file: it layers an overlay that strips host ports, pins built images, adds the
 * edge proxy, labels every service and mounts declared secrets.
 */
export function compile(spec: LoadedSpec, ctx: CompileContext): CompiledEnv {
  const x = spec.xenv;
  const vars = compileVars(spec, ctx);
  const builds = buildInputs(spec, vars);
  const active = activeServices(spec);
  const dir = ctx.paths.compiledDir;

  const images: Record<string, string> = {};
  for (const b of builds) images[b.service] = imageRef(x.project, b.shareWith ?? b.service, ctx.digests[b.service] ?? "unbuilt", ctx.imagePrefix);

  const routes: CompiledRoute[] = Object.entries(x.expose).map(([name, e]) => {
    const r: CompiledRoute = { name, service: e.service, port: e.port, kind: e.kind };
    if (e.kind === "http") r.hostname = routeHost(name, ctx.slug, ctx.gateway);
    if (e.public) {
      r.public = true;
      if (ctx.public && x.public.provider === "pixie") r.publicHostname = publicHost(name, ctx.public);
    }
    return r;
  });
  const urls: Record<string, string> = {};
  for (const r of routes) if (r.kind === "http") urls[r.name] = routeUrl(r.name, ctx.slug, ctx.gateway);

  const have = new Set(ctx.secretNames);
  const secrets: CompiledSecret[] = Object.values(x.secrets)
    .filter((s) => s.required || have.has(s.name))
    .map((s) => ({ name: s.name, targets: s.targets, required: s.required, asEnv: s.asEnv }));

  const caddyfile = edgeCaddyfile(routes, ctx.gateway.port, ctx.gateway.domain);
  const overlay = overlayDoc(spec, ctx, { active, builds, images, routes, secrets, caddyfile });

  const composeArgs = ["-p", ctx.slug, "--project-directory", ctx.paths.root];
  for (const f of spec.includeFiles) composeArgs.push("-f", posix.join(ctx.paths.root, f));
  composeArgs.push("-f", posix.join(dir, COMPILED_FILES.spec));
  for (const f of spec.extraFiles) composeArgs.push("-f", posix.join(ctx.paths.root, f));
  composeArgs.push("-f", posix.join(dir, COMPILED_FILES.overlay));
  // --env-file replaces the project's .env, so pass it first to keep the customer's interpolation working.
  if (spec.hasDotEnv) composeArgs.push("--env-file", posix.join(ctx.paths.root, ".env"));
  composeArgs.push("--env-file", posix.join(dir, COMPILED_FILES.vars));
  for (const p of x.compose.profiles) composeArgs.push("--profile", p);

  return {
    project: x.project,
    composeArgs,
    ...(x.public.provider === "pixie" ? { publicProvider: "pixie" as const } : {}),
    files: {
      [COMPILED_FILES.overlay]: overlay,
      [COMPILED_FILES.spec]: spec.specCompose,
      [COMPILED_FILES.vars]: formatVars(vars),
      [COMPILED_FILES.caddyfile]: caddyfile,
    },
    routes, urls, vars, builds, images,
    ready: x.ready,
    data: x.data,
    cloud: x.cloud,
    secrets,
    hooks: x.hooks,
    verify: x.verify,
    sync: x.sync,
    lifecycle: x.lifecycle,
    services: active,
    ...(spec.selected ? { selected: spec.selected } : {}),
    specDigest: spec.contentDigest,
  };
}

/** What the executor reports of a compile to the control plane (design §5.3): names and routes, never the spec's content. */
export function summarize(c: CompiledEnv): CompiledSummary {
  return {
    specDigest: c.specDigest,
    routes: c.routes.map((r) => ({ name: r.name, ...(r.hostname ? { hostname: r.hostname } : {}), kind: r.kind, ...(r.public ? { public: true as const } : {}) })),
    ...(c.publicProvider === "pixie" ? { publicProvider: "pixie" as const } : {}),
    urls: { ...c.urls },
    lifecycle: { ...c.lifecycle },
    services: [...c.services],
    builds: c.builds.map((b) => b.service),
    checks: Object.keys(c.verify.scenarios),
    shipIgnored: [...c.sync.shipIgnored],
  };
}

function httpRoutes(spec: LoadedSpec): string[] {
  return Object.entries(spec.xenv.expose).filter(([, e]) => e.kind === "http").map(([n]) => n);
}

/** Host-based routing inside the env. Host is passed through unchanged, so presigned URLs still verify. */
export function edgeCaddyfile(routes: CompiledRoute[], port: number = EDGE_PORT, domain = "localhost"): string {
  const lines = ["{", "\tauto_https off", "\tadmin off", "}", "", `:${port} {`];
  for (const r of routes) {
    if (r.kind !== "http" || !r.hostname) continue;
    const m = `route_${r.name.replace(/-/g, "_")}`;
    const hosts = [...hostAliases(r.hostname, domain), ...(r.publicHostname ? [r.publicHostname] : [])];
    lines.push(`\t@${m} host ${hosts.join(" ")}`, `\thandle @${m} {`, `\t\treverse_proxy ${r.service}:${r.port}`, "\t}");
  }
  lines.push("\thandle {", '\t\trespond "pixie-edge: no route for {host}" 404', "\t}", "}", "");
  return lines.join("\n");
}

interface OverlayParts {
  active: string[];
  builds: BuildInput[];
  images: Record<string, string>;
  routes: CompiledRoute[];
  secrets: CompiledSecret[];
  caddyfile: string;
}

function overlayDoc(spec: LoadedSpec, ctx: CompileContext, p: OverlayParts): string {
  const x = spec.xenv;
  const dir = ctx.paths.compiledDir;
  const labels = { "pixie.env": ctx.envId, "pixie.project": x.project };
  const services: Record<string, Record<string, unknown>> = {};
  const resetPaths: string[][] = [];

  for (const name of p.active) {
    const s: Record<string, unknown> = { ports: [], labels };
    resetPaths.push(["services", name, "ports"]);
    services[name] = s;
  }
  for (const b of p.builds) {
    const s = services[b.service]!;
    s.image = p.images[b.service];
    s.pull_policy = "never";
    if (b.shareWith) {
      s.build = null;
      resetPaths.push(["services", b.service, "build"]);
    }
  }
  for (const sec of p.secrets) {
    for (const t of sec.targets) {
      const s = services[t];
      if (!s) continue;
      s.secrets = [...((s.secrets as string[] | undefined) ?? []), sec.name];
      if (sec.asEnv) s.env_file = [posix.join(dir, "secrets", `${t}.env`)];
    }
  }

  const aliases = p.routes.filter((r) => r.kind === "http" && r.hostname).flatMap((r) => hostAliases(r.hostname!, ctx.gateway.domain));
  const networks: Record<string, { aliases: string[] }> = {};
  for (const svc of new Set(p.routes.filter((r) => r.kind === "http").map((r) => r.service))) {
    for (const n of serviceNetworks(spec, svc)) networks[n] = { aliases };
  }
  if (Object.keys(networks).length === 0) networks.default = { aliases };
  services[EDGE_SERVICE] = {
    image: EDGE_IMAGE,
    command: ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"],
    configs: [{ source: "pixie_edge_caddyfile", target: "/etc/caddy/Caddyfile" }],
    ports: [ctx.runtime === "ec2" ? `127.0.0.1:${ctx.gateway.port}:${ctx.gateway.port}` : `127.0.0.1::${ctx.gateway.port}`],
    networks,
    // Compose leaves a running container alone when only a config's content changes: the routes' hash in a label makes
    // a change to the routes alone, such as gaining public access, recreate the edge.
    labels: { ...labels, "pixie.role": "edge", "pixie.edge-config": createHash("sha256").update(p.caddyfile).digest("hex").slice(0, 16) },
    restart: "unless-stopped",
  };

  const top: Record<string, unknown> = {
    services,
    configs: { pixie_edge_caddyfile: { content: p.caddyfile } },
  };
  if (p.secrets.length) {
    top.secrets = Object.fromEntries(p.secrets.map((s) => [s.name, { file: posix.join(dir, "secrets", s.name) }]));
  }

  const doc = new Document(top, { aliasDuplicateObjects: false });
  for (const path of resetPaths) {
    const node = doc.getIn(path, true) as YamlNode | undefined;
    if (node) node.tag = "!reset";
  }
  return `# Generated by @pixie/env-spec for env ${ctx.envId} (generation ${ctx.generation}). Do not edit.\n${doc.toString({ lineWidth: 0 })}`;
}

/** Networks a service joins. A service with neither `networks` nor `network_mode` is on `default`. */
function serviceNetworks(spec: LoadedSpec, service: string): string[] {
  const d = spec.services[service]?.def;
  if (!d || d.network_mode) return [];
  if (Array.isArray(d.networks)) return d.networks.map(String);
  if (d.networks && typeof d.networks === "object") return Object.keys(d.networks);
  return ["default"];
}
