import type { CompiledEnv } from "@pixie/env-spec";
import { jobError } from "../../protocol/jobs.js";
import { parseCsv, psqlArgv } from "../../protocol/sql.js";
import type { RuntimeHandle } from "../../protocol/types.js";
import type { EnvContext } from "../../plugins/api.js";
import type { StepEnv } from "../executor.js";

export function handleOf(s: StepEnv): RuntimeHandle {
  const h = (s.job.payload as { handle: RuntimeHandle | null }).handle;
  if (!h) throw jobError("host_lost", "the env has no host; run env_up to provision one", { retryable: false });
  return h;
}

/** Builds and starts refuse to run on a host whose self-stop timer isn't armed (design §8.2, T5). */
export async function requireExpiry(s: StepEnv, h: RuntimeHandle): Promise<void> {
  if (!s.runtime.caps.selfExpiry) return;
  const obs = await s.runtime.inspectHost(h);
  s.observe({ host: obs });
  // A host its own timer stopped has no timer left to arm: say it stopped, which is what went wrong.
  if (obs.state !== "running") throw jobError("host_lost", `the host is ${obs.state}, as when its self-stop timer ran out; refusing to build or start on it`, { retryable: false });
  if (obs.expiryArmedUntil === null) {
    throw jobError("policy", "the host has no self-stop timer armed; refusing to build or start on it", { retryable: false });
  }
}

/** The plugin's per-env context (I10). */
export function envContext(s: StepEnv, h: RuntimeHandle, compiled: CompiledEnv, slug = compiled.vars.ENV_ID ?? ""): EnvContext {
  const project = compiled.project;
  const base = s.ctx.plugins.context(project);
  return {
    ...base,
    env: { id: s.job.envId, slug, urls: compiled.urls, project },
    exec: (service, argv) => s.runtime.exec(h, compiled, { service, argv }),
    sql: async (service, db, query) => {
      const r = await s.runtime.exec(h, compiled, { service, argv: psqlArgv(db), stdin: `${query.trim().replace(/;+\s*$/, "")};\n` });
      if (r.code !== 0) throw new Error(`psql failed: ${r.stderr.trim()}`);
      return parseCsv(r.stdout).slice(1); // rows only: drop psql's header row
    },
    readShippedFile: async (path) => {
      if (!compiled.sync.shipIgnored.includes(path)) throw new Error(`${path} is not in sync.ship_ignored`);
      const t = await s.runtime.transport(h);
      const r = await t.run(["cat", `${hostPaths(compiled).root}/${path}`]);
      if (r.code !== 0) throw new Error(`cannot read ${path}`);
      return r.stdout;
    },
  };
}

/** The stack root and compiled dir on the host, as the compiler wrote them into the compose args. */
export function hostPaths(compiled: CompiledEnv): { root: string; compiledDir: string } {
  const a = compiled.composeArgs;
  const root = a[a.indexOf("--project-directory") + 1] ?? "";
  const files = a.flatMap((x, i) => (x === "-f" ? [a[i + 1]!] : []));
  const overlay = files[files.length - 1] ?? "";
  return { root, compiledDir: overlay.slice(0, overlay.lastIndexOf("/")) };
}
