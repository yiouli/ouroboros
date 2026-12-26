// The throwaway certificate authority the filter's proxies sign with inside launched environments (filter.py), made
// once on this machine. Only those environments trust it.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function filterCa(cacheDir) {
  const dir = join(cacheDir, "filter-ca");
  if (existsSync(dir)) return dir;
  const tmp = `${dir}.${process.pid}`;
  mkdirSync(tmp, { recursive: true });
  const f = (n) => join(tmp, n);
  const openssl = (...a) => execFileSync("openssl", a, { stdio: "ignore" });
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650", "-subj", "/CN=build-bench filter/O=build-bench",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout", f("key.pem"), "-out", f("mitmproxy-ca-cert.pem"));
  openssl("dhparam", "-dsaparam", "-out", f("mitmproxy-dhparam.pem"), "2048");
  writeFileSync(f("mitmproxy-ca.pem"), readFileSync(f("key.pem"), "utf8") + readFileSync(f("mitmproxy-ca-cert.pem"), "utf8"));
  writeFileSync(f("bundle.pem"), readFileSync("/etc/ssl/certs/ca-certificates.crt", "utf8") + readFileSync(f("mitmproxy-ca-cert.pem"), "utf8"));
  rmSync(f("key.pem"));
  renameSync(tmp, dir);
  return dir;
}
