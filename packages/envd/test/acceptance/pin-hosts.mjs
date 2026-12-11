// Loaded with `node --import` into the hosted checks' own pixie-env and envd, and imported by their test processes:
// pins the run's staging names to the address staging.sh recorded, as the BYOC suite does in its own process (S17).
// This machine's resolver fails getaddrinfo for those names now and then minutes after they answered. The hosted
// harness pins them only after Route 53's own nameservers (test-dns-answer) answered NOERROR with exactly that
// address, so a wrong or missing record still fails the run. PIXIE_E2E_PIN_HOSTS="<host>=<ip>,<host>=<ip>".
import dns from "node:dns";

const pins = new Map(
  (process.env.PIXIE_E2E_PIN_HOSTS ?? "").split(",").filter(Boolean).map((p) => p.split("=")).filter(([h, ip]) => h && /^\d+\.\d+\.\d+\.\d+$/.test(ip ?? "")),
);
if (pins.size && !dns.lookup.pixiePinned) {
  const lookup = dns.lookup;
  const pinned = (host, opts, cb) => {
    const done = typeof opts === "function" ? opts : cb;
    const ip = pins.get(host);
    if (!ip) return lookup(host, opts, cb);
    const all = typeof opts === "object" && opts !== null && opts.all;
    process.nextTick(() => (all ? done(null, [{ address: ip, family: 4 }]) : done(null, ip, 4)));
  };
  pinned.pixiePinned = true;
  dns.lookup = pinned;
  const plookup = dns.promises.lookup;
  dns.promises.lookup = async (host, opts) => {
    const ip = pins.get(host);
    if (!ip) return plookup(host, opts);
    return typeof opts === "object" && opts?.all ? [{ address: ip, family: 4 }] : { address: ip, family: 4 };
  };
}
