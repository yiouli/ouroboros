/** URL tokens written to `env.vars` (design §6.3) and compose-style interpolation for build args. */

export interface TokenInput {
  slug: string;
  gateway: { port: number; domain: string };
  /** Route names that get hostnames (http routes). */
  routes: string[];
  dataOutputs: Record<string, Record<string, string>>;
  /** Public route names, which get `ENV_PUBLIC_URL_<route>`. */
  publicRoutes?: string[];
  /** The public names' token and domain while public access is on; the variables are empty without it. */
  public?: { token: string; domain: string };
}

/** Route names containing `-` become `_` in token names. */
export function tokenName(route: string): string {
  return route.replace(/-/g, "_");
}

export function envDomain(slug: string, domain: string): string {
  return `${slug}.${domain}`;
}

export function routeHost(route: string, slug: string, gateway: { port: number; domain: string }): string {
  return `${route}.${envDomain(slug, gateway.domain)}`;
}

/**
 * Every name an env route answers to: its own, plus the `.localhost` form when a gateway domain is
 * set, so in-env code and browsers that use either reach it (design §9.1, §9.2).
 */
export function hostAliases(hostname: string, domain: string): string[] {
  if (domain === "localhost" || !hostname.endsWith(`.${domain}`)) return [hostname];
  return [hostname, `${hostname.slice(0, -domain.length)}localhost`];
}

export function routeUrl(route: string, slug: string, gateway: { port: number; domain: string }): string {
  return `http://${routeHost(route, slug, gateway)}:${gateway.port}`;
}

export function tokenVars(t: TokenInput): Record<string, string> {
  const vars: Record<string, string> = {
    ENV_ID: t.slug,
    ENV_DOMAIN: envDomain(t.slug, t.gateway.domain),
    ENV_GATEWAY_PORT: String(t.gateway.port),
  };
  for (const r of t.routes) {
    vars[`ENV_URL_${tokenName(r)}`] = routeUrl(r, t.slug, t.gateway);
    vars[`ENV_HOST_${tokenName(r)}`] = `${routeHost(r, t.slug, t.gateway)}:${t.gateway.port}`;
  }
  for (const r of t.publicRoutes ?? []) vars[`ENV_PUBLIC_URL_${tokenName(r)}`] = t.public ? `https://${publicHost(r, t.public)}` : "";
  for (const [name, outputs] of Object.entries(t.dataOutputs)) {
    for (const [k, v] of Object.entries(outputs)) vars[`ENV_DATA_${tokenName(name)}_${k}`] = v;
  }
  return vars;
}

/**
 * Compose-style interpolation: `$$` escapes, `${VAR}`, `${VAR:-default}`, `${VAR-default}` and `$VAR`.
 * Unknown variables are left as written, so a digest never silently depends on an empty string.
 */
export function interpolate(s: string, vars: Record<string, string>): string {
  return s.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (whole, braced: string | undefined, op: string | undefined, dflt: string | undefined, bare: string | undefined) => {
      if (whole === "$$") return "$$";
      const name = braced ?? bare!;
      const v = vars[name];
      if (op === ":-") return v === undefined || v === "" ? dflt ?? "" : v;
      if (op === "-") return v === undefined ? dflt ?? "" : v;
      return v ?? whole;
    });
}

/** Variable names a string references (for the secret-in-build-arg rule). */
export function referencedVars(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)[^}]*\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)) out.push((m[1] ?? m[2])!);
  return out;
}

/** `KEY=value` lines. Values are written raw; compose env files don't interpolate quoted-free values. */
export function formatVars(vars: Record<string, string>): string {
  return Object.keys(vars).sort().map((k) => `${k}=${vars[k]}`).join("\n") + "\n";
}

/** A public route's internet host name, `<route>-<token>.<domain>` (design §9.5). */
export function publicHost(route: string, pub: { token: string; domain: string }): string {
  return `${route}-${pub.token}.${pub.domain}`;
}
