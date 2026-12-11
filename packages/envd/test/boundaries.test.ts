import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

/** Top-level src/ directory each relative import of a file resolves to, or the package name. */
function imports(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const out: string[] = [];
  // `import x from "…"`, `export … from "…"` and a bare `import "…"`.
  for (const m of text.matchAll(/^\s*(?:import|export)\s(?:[^;]*?from\s+)?"([^"]+)"/gms)) {
    const spec = m[1]!;
    if (!spec.startsWith(".")) out.push(spec);
    else out.push(relative(SRC, join(file, "..", spec)).split("/")[0]!.replace(/\.js$/, ""));
  }
  return out;
}

const area = (f: string) => relative(SRC, f).split("/")[0]!;

/** Node built-ins that read or run something on this machine, which keep the control plane from being metadata-only. */
const READS = ["node:fs", "node:fs/promises", "node:child_process"];

describe("import boundaries (design §4.3)", () => {
  const all = files(SRC);
  const bad = (from: string[], allowed: (i: string) => boolean) => all.filter((f) => from.includes(area(f))).flatMap((f) =>
    imports(f).filter((i) => !allowed(i)).map((i) => `${relative(SRC, f)} → ${i}`));

  it("control/ imports only protocol/ and itself: no compiler, no file, no runtime (SEAM-5)", () => {
    expect(bad(["control"], (i) => ["control", "protocol"].includes(i) || (i.startsWith("node:") && !READS.includes(i)))).toEqual([]);
  });

  it("agent/, runtime/, data/ and relay/ never import control/ or local/ (SEAM-5)", () => {
    expect(bad(["agent", "runtime", "data", "relay"], (i) => i !== "control" && i !== "local")).toEqual([]);
  });

  it("local/ never imports control/, agent/ or runtime/, reaching them only through protocol/ (SEAM-5)", () => {
    expect(all.filter((f) => area(f) === "local").length).toBeGreaterThan(2);
    expect(bad(["local"], (i) => !["control", "agent", "runtime"].includes(i))).toEqual([]);
  });

  it("only daemon.ts wires a role's parts together: nothing else imports two of control/, agent/ and local/ (SEAM-5)", () => {
    const parts = ["control", "agent", "local"];
    // index.ts is the package's barrel: it re-exports each part and calls none of them.
    const wiring = all.filter((f) => !parts.includes(area(f)) && !["daemon.ts", "index.ts"].includes(relative(SRC, f)))
      .filter((f) => new Set(imports(f).filter((i) => parts.includes(i))).size > 1).map((f) => relative(SRC, f));
    expect(wiring).toEqual([]);
  });

  it("protocol/ imports nothing else from envd", () => {
    const bad = all.filter((f) => area(f) === "protocol").flatMap((f) =>
      imports(f).filter((i) => !["protocol", "@pixie/env-spec"].includes(i) && !i.startsWith("node:")).map((i) => `${relative(SRC, f)} → ${i}`));
    expect(bad).toEqual([]);
  });

  it("ships no stdio tool server: sessions share envd's MCP endpoint (GH-296)", () => {
    const pkg = JSON.parse(readFileSync(join(SRC, "../package.json"), "utf8")) as { bin: Record<string, string> };
    expect(Object.keys(pkg.bin).sort()).toEqual(["envd", "pixie-env", "pixie-env-hook"]);
  });

  it("only envd's own entry loads daemon.ts; the CLI and hooks read paths from paths.ts (GH-296)", () => {
    // daemon.ts wires every runtime, the AWS SDK included, so loading it costs each short-lived process about 80 MB.
    const loaders = all.filter((f) => /["']\.{1,2}\/(?:\.\.\/)*daemon\.js["']/.test(readFileSync(f, "utf8"))).map((f) => relative(SRC, f));
    expect(loaders).toEqual(["bin/envd.ts", "index.ts"]); // index.ts is the library barrel
  });

  it("sweeper/ imports nothing else of envd: only itself, node built-ins and the AWS SDK clients the Lambda runtime ships (SWP-6)", () => {
    const sweeper = all.filter((f) => area(f) === "sweeper");
    expect(sweeper.length).toBeGreaterThan(1);
    const bad = sweeper.flatMap((f) =>
      imports(f).filter((i) => !["sweeper", "@aws-sdk/client-ec2", "@aws-sdk/client-ssm"].includes(i) && !i.startsWith("node:")).map((i) => `${relative(SRC, f)} → ${i}`));
    expect(bad).toEqual([]);
  });

  it("the Store interface in control/store.ts stands without the SQLite store, which implements it (SEAM-4)", () => {
    const text = readFileSync(join(SRC, "control/store.ts"), "utf8");
    expect(text).toMatch(/export interface Store \{/);
    expect([...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]).filter((i) => /sqlite/.test(i!))).toEqual([]);
    expect(readFileSync(join(SRC, "control/store-sqlite.ts"), "utf8")).toMatch(/class SqliteStore implements Synced<Store>/);
  });

  it("local/ holds project resolution, fingerprints, beforeSync, gateway registration and evidence reads; nothing outside it does them (SEAM-1)", () => {
    const text = (f: string) => readFileSync(join(SRC, f), "utf8");
    expect(text("local/project.ts")).toMatch(/resolveTarget[\s\S]*fingerprint\([\s\S]*beforeSync\?*\(/);
    expect(text("local/events.ts")).toMatch(/exposer\.register\(/);
    expect(text("local/evidence.ts")).toMatch(/manifest/);
    const outside = all.filter((f) => area(f) !== "local" && !["plugins", "gateway"].includes(area(f)) && !["daemon.ts", "index.ts"].includes(relative(SRC, f)));
    expect(outside.filter((f) => /\.beforeSync\?*\.?\(|exposer\.(register|unregister|setSleeping)\(/.test(readFileSync(f, "utf8"))).map((f) => relative(SRC, f))).toEqual([]);
  });

  it("checks real files (the scan isn't empty)", () => {
    expect(all.filter((f) => area(f) === "control").length).toBeGreaterThan(5);
  });
});
