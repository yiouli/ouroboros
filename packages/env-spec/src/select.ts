import { activeServices } from "./digest.js";
import { SpecError, type LoadedSpec } from "./load.js";

/**
 * The spec narrowed to the named services and every active service they reach through `depends_on`, as `pixie-env
 * up --services` asks (GH-1149): routes, builds, the ready gate, hooks, data and cloud entries of other services go.
 */
export function selectServices(spec: LoadedSpec, names: string[]): LoadedSpec {
  const active = activeServices(spec);
  const unknown = names.filter((n) => !active.includes(n));
  if (unknown.length) throw new SpecError(spec.specPath, "", `no service named ${unknown.join(", ")}; the services are ${active.join(", ")}`);
  const keep = new Set<string>();
  const visit = (n: string) => {
    if (keep.has(n) || !active.includes(n)) return;
    keep.add(n);
    const deps = spec.services[n]!.def.depends_on as string[] | Record<string, unknown> | undefined;
    for (const d of Array.isArray(deps) ? deps : Object.keys(deps ?? {})) visit(d);
  };
  names.forEach(visit);
  const has = (s: string | undefined) => s === undefined || keep.has(s);
  const x = spec.xenv;
  const expose = Object.fromEntries(Object.entries(x.expose).filter(([, e]) => keep.has(e.service)));
  return {
    ...spec,
    services: Object.fromEntries(Object.entries(spec.services).filter(([n]) => keep.has(n))),
    selected: [...keep].sort(),
    xenv: {
      ...x,
      expose,
      build: Object.fromEntries(Object.entries(x.build).filter(([n]) => keep.has(n))),
      data: Object.fromEntries(Object.entries(x.data).filter(([, d]) => has(d.server) && has(d.migrateService) && d.seed.every((c) => keep.has(c.service)))),
      cloud: Object.fromEntries(Object.entries(x.cloud).filter(([, c]) => keep.has(c.service))),
      hooks: { afterUp: x.hooks.afterUp.filter((h) => keep.has(h.service)) },
      ready: {
        ...x.ready,
        completed: x.ready.completed.filter((s) => keep.has(s)),
        healthy: x.ready.healthy.filter((s) => keep.has(s)),
        probes: x.ready.probes.filter((p) => p.route in expose),
      },
    },
  };
}
