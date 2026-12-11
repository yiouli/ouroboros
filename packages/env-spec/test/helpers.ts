import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { SpecFs, TreeReader } from "../src/index.js";

export const ROOT = "/repo";

/** In-memory SpecFs. `links` maps a path prefix to its symlink target. */
export function memFs(files: Record<string, string>, links: Record<string, string> = {}): SpecFs {
  return {
    async readFile(p) {
      return files[p] ?? null;
    },
    async realpath(p) {
      for (const [from, to] of Object.entries(links)) {
        if (p === from || p.startsWith(`${from}/`)) return to + p.slice(from.length);
      }
      return p;
    },
  };
}

/** Loads a fixture directory into memory, mounted at `root`. */
export function fixtureFiles(name: string, root = ROOT): Record<string, string> {
  const dir = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else out[join(root, relative(dir, p))] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

/** A git tree as path → oid. Supports `:(glob)` pathspecs with `**` and `*`, and literal paths. */
export class FakeTree implements TreeReader {
  constructor(public files: Record<string, string>) {}

  async entries(_treeId: string, pathspecs: string[]) {
    const res = pathspecs.map(toRegex);
    return Object.entries(this.files)
      .filter(([p]) => res.some((re) => re.test(p)))
      .map(([path, oid]) => ({ path, mode: "100644", oid }));
  }
}

function toRegex(spec: string): RegExp {
  if (!spec.startsWith(":(glob)")) return new RegExp(`^${escape(spec)}(/.*)?$`);
  const g = spec.slice(":(glob)".length);
  let re = "";
  for (let i = 0; i < g.length; i++) {
    if (g.startsWith("**/", i)) { re += "(?:.*/)?"; i += 2; }
    else if (g.startsWith("**", i)) { re += ".*"; i += 1; }
    else if (g[i] === "*") re += "[^/]*";
    else re += escape(g[i]!);
  }
  return new RegExp(`^${re}$`);
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
