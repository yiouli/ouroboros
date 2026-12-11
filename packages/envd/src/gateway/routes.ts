/** Host-header handling for the gateway (design §9.1). */

/** Lowercased hostname without port or trailing dot, or null when the header is malformed. */
export function hostnameOf(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  let h = hostHeader.trim().toLowerCase();
  if (h.startsWith("[")) return null; // IPv6 literals are never env hostnames
  const colon = h.lastIndexOf(":");
  if (colon >= 0) {
    if (!/^\d+$/.test(h.slice(colon + 1))) return null;
    h = h.slice(0, colon);
  }
  h = h.replace(/\.$/, "");
  return /^[a-z0-9.-]+$/.test(h) ? h : null;
}

/**
 * Only names under `.localhost` or the gateway domain are served. Anything else (an attacker's
 * domain that resolves to 127.0.0.1, a bare IP) is refused, which blocks DNS rebinding.
 */
export function allowedHost(hostname: string, domain: string): boolean {
  return hostname.endsWith(".localhost") || hostname.endsWith(`.${domain}`);
}
