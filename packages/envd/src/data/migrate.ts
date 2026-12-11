/**
 * The `migrate` data provider (design §10): datastores run as containers inside the env, start
 * empty, and the project's one-shot migrate service (a `ready.completed` service) brings them up to
 * date on every boot. `provision` waits for it to exit 0 in this boot, then runs the seed commands; `reset` removes the reset volumes,
 * boots again, waits for migrate and seeds.
 */
import { posix } from "node:path";
import { jobError } from "../protocol/jobs.js";
import type { DataContext, DataProvider, DataState } from "./types.js";

export interface MigrateOptions {
  pollMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export class MigrateProvider implements DataProvider {
  readonly kind = "migrate" as const;

  constructor(private readonly opts: MigrateOptions = {}) {}

  async provision(ctx: DataContext): Promise<DataState> {
    if (ctx.spec.migrateService) await this.waitForMigrate(ctx, ctx.spec.migrateService, ctx.bootStartedAt ?? 0);
    await this.seed(ctx, false);
    return this.state(ctx);
  }

  async reset(ctx: DataContext): Promise<DataState> {
    const { runtime: rt, handle: h, compiled: c, spec } = ctx;
    const slug = String(h.slug ?? h.id);
    await rt.stopStack(h, c);
    const t = await rt.transport(h);
    // Containers hold their volumes; remove them first, then the volumes.
    await t.run(["docker", "compose", ...c.composeArgs, "rm", "-f", "-s"]);
    for (const v of spec.resetVolumes) {
      const r = await t.run(["docker", "volume", "rm", "-f", `${slug}_${v}`]);
      if (r.code !== 0) throw jobError("internal", `removing volume ${v} failed (exit ${r.code})`);
    }
    const ticket = await rt.up(h, c, { generation: ctx.generation }, ctx.step);
    const out = await rt.awaitBoot(h, ticket, c.ready.timeoutMs, ctx.step);
    if (out.exitCode !== 0) throw jobError("boot_failed", `restart after reset exited ${out.exitCode}; read its output with env_logs`);
    if (spec.migrateService) await this.waitForMigrate(ctx, spec.migrateService, ticket.startedAt);
    await this.seed(ctx, true);
    return this.state(ctx);
  }

  async release(): Promise<void> {}

  private state(ctx: DataContext): DataState {
    return { provider: "migrate", templateVersion: `g${ctx.generation}`, seededAt: ctx.step.now(), outputs: {} };
  }

  /** Seeds once per generation (a marker on the host), or always after a reset. */
  private async seed(ctx: DataContext, force: boolean): Promise<void> {
    if (!ctx.spec.seed.length) return;
    const t = await ctx.runtime.transport(ctx.handle);
    const dir = posix.join(compiledDir(ctx), "markers");
    const marker = posix.join(dir, `seed-${ctx.spec.name}-g${ctx.generation}`);
    if (!force && (await t.run(["test", "-f", marker])).code === 0) return;
    for (const s of ctx.spec.seed) {
      const r = await ctx.runtime.exec(ctx.handle, ctx.compiled, { service: s.service, argv: ["sh", "-c", s.command], timeoutMs: 15 * 60_000 });
      if (r.code !== 0) throw jobError("boot_failed", `seed "${s.service}: ${s.command}" exited ${r.code}: ${r.stderr.trim().slice(-2000)}`);
    }
    await t.writeFile(marker, String(ctx.step.now()));
  }

  private async waitForMigrate(ctx: DataContext, service: string, since: number): Promise<void> {
    // Within the boot's own readiness deadline when the boot's start is known, so seed can't wait twice as long.
    const deadline = (since > 0 ? since : ctx.step.now()) + ctx.compiled.ready.timeoutMs;
    const sleep = this.opts.sleep ?? ((ms, signal) => new Promise<void>((r, j) => {
      const t = setTimeout(r, ms);
      signal.addEventListener("abort", () => { clearTimeout(t); j(signal.reason); }, { once: true });
    }));
    for (;;) {
      const st = await ctx.runtime.stackStatus(ctx.handle, ctx.compiled);
      const m = st.services.find((s) => s.name === service);
      if (m?.state === "exited" && (m.startedAt === undefined || m.startedAt >= since - 1000)) {
        if (m.exitCode !== 0) throw jobError("boot_failed", `${service} exited ${m.exitCode} in this boot`);
        return;
      }
      if (ctx.step.now() >= deadline) throw jobError("timeout", `${service} did not finish in this boot`);
      await ctx.step.heartbeat();
      await sleep(this.opts.pollMs ?? 2_000, ctx.step.signal);
    }
  }
}

function compiledDir(ctx: DataContext): string {
  const a = ctx.compiled.composeArgs;
  const files = a.flatMap((x, i) => (x === "-f" ? [a[i + 1]!] : []));
  return posix.dirname(files[files.length - 1] ?? ".");
}
