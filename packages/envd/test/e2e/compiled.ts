import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CompiledEnv } from "@pixie/env-spec";

/** The executor's compile of an env's newest generation, kept in its state dir (design §5.4); the control plane holds none. */
export function compiledOf(stateDir: string, envId: string): CompiledEnv {
  const dir = join(stateDir, "envs", envId, "generations");
  const latest = readdirSync(dir).map((f) => Number(f.replace(/\.json$/, ""))).filter(Number.isFinite).sort((a, b) => b - a)[0];
  return JSON.parse(readFileSync(join(dir, `${latest}.json`), "utf8")) as CompiledEnv;
}
