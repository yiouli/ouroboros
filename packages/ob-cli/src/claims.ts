/**
 * The VMs a project's units claim (docs/hosted-envd-service/fit-size.md): each unit's `footprint.runner` and
 * `footprint.builder` in the profile, in vCPUs and GB, written into the repo's env spec, `compose.env.yaml`, where a
 * hosted service reads them. One environment runs every unit's services, so its runner claim is the largest of the
 * units' runner claims, each resource on its own; a built service's builder claim is that of the unit whose paths
 * hold its Dockerfile.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isMap, parseDocument, type Node, type YAMLMap } from "yaml";
import { partOf, unitsOf } from "./parts.js";
import type { SyncLine } from "./skills.js";

export const SPEC_FILE = "compose.env.yaml";
const RESOURCES = ["cpus", "memory_gb", "disk_gb"] as const;
type Footprint = Partial<Record<(typeof RESOURCES)[number], number>>;

const footprintOf = (unit: Record<string, unknown>, kind: "runner" | "builder"): Footprint => {
  const f = (unit.footprint as Record<string, unknown> | undefined)?.[kind] as Record<string, unknown> | undefined;
  return Object.fromEntries(RESOURCES.filter((r) => typeof f?.[r] === "number").map((r) => [r, f![r] as number]));
};

/** A claim as the spec writes it, on one line: `{ cpus: 2, memory_gb: 6 }`. */
const flow = (f: Footprint): string => `{ ${Object.entries(f).map(([k, v]) => `${k}: ${v}`).join(", ")} }`;

/**
 * The spec's text with the value at `path` set to `value`, a flow map's text, changing nothing else in the file: the
 * value's own text replaced when the key is there, else the key added to its map, the maps above it made as needed.
 */
function setText(text: string, path: string[], value: string): string {
  const doc = parseDocument(text);
  const node = doc.getIn(path, true) as Node | undefined;
  if (node?.range) return text.slice(0, node.range[0]) + value + text.slice(node.range[1]);
  const parent = doc.getIn(path.slice(0, -1), true) as YAMLMap | undefined;
  const key = path.at(-1)!;
  if (!isMap(parent) || !parent.range) return setText(text, path.slice(0, -1), `{ ${key}: ${value} }`);
  if (parent.flow) {
    const close = text.lastIndexOf("}", parent.range[1]);
    const before = text.slice(0, close).trimEnd();
    return `${before}${before.endsWith("{") ? "" : ","} ${key}: ${value} ${text.slice(close)}`;
  }
  const first = parent.items[0]?.key as Node | undefined;
  const indent = first?.range ? first.range[0] - text.lastIndexOf("\n", first.range[0] - 1) - 1 : 2;
  const end = parent.range[1] - (text.slice(0, parent.range[1]).endsWith("\n") ? 1 : 0);
  return `${text.slice(0, end)}\n${" ".repeat(indent)}${key}: ${value}${text.slice(end)}`;
}

/** Writes (or, with check, compares) the spec's claims from the profile; nothing when no unit claims anything. */
export function syncClaims(values: Record<string, unknown>, root: string, check = false): SyncLine[] {
  const file = join(root, SPEC_FILE);
  const units = unitsOf(values);
  if (!existsSync(file) || !Object.values(units).some((u) => u.footprint)) return [];
  const before = readFileSync(file, "utf8");
  const runner: Footprint = {};
  for (const u of Object.values(units)) {
    for (const [r, v] of Object.entries(footprintOf(u, "runner")) as [keyof Footprint, number][]) runner[r] = Math.max(runner[r] ?? 0, v);
  }
  let after = before;
  if (Object.keys(runner).length) after = setText(after, ["x-env", "runtime", "resources"], flow(runner));
  const services = (parseDocument(before).toJS() as { services?: Record<string, { build?: string | { context?: string; dockerfile?: string } } | null> }).services ?? {};
  for (const [name, svc] of Object.entries(services)) {
    const build = svc?.build;
    if (build === undefined) continue;
    const context = typeof build === "string" ? build : build.context ?? ".";
    const dockerfile = posix.normalize(posix.join(context, (typeof build === "object" && build.dockerfile) || "Dockerfile"));
    const unit = units[partOf(dockerfile, values)];
    const claim = unit ? footprintOf(unit, "builder") : {};
    if (!Object.keys(claim).length) continue;
    if (!parseDocument(after).hasIn(["x-env", "build", name])) after = setText(after, ["x-env", "build", name], "{ paths: [] }");
    after = setText(after, ["x-env", "build", name, "resources"], flow(claim));
  }
  if (after === before) return [{ status: "unchanged", file: SPEC_FILE }];
  if (!check) writeFileSync(file, after);
  return [{ status: check ? "stale" : "updated", file: SPEC_FILE }];
}
