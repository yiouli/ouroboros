/** Wires the production envd: config, SQLite, controller, executor, gateway and the IPC socket; and the hosted client and executor roles. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { ImageApiBuilder } from "./agent/build.js";
import { LocalImageBuilder } from "./agent/build/local-builder.js";
import { CACHE_KEEP_DAYS, VmImageBuilder } from "./agent/build/vm-builder.js";
import { Executor } from "./agent/executor.js";
import { gatewayProbe } from "./agent/probe.js";
import { gatewayFetch } from "./agent/verify-target.js";
import { secretResolver } from "./agent/secrets.js";
import { GitWorkspace } from "./agent/source.js";
import { controlConfig, defaultStateDir, loadConfig, type OperatorConfig } from "./config.js";
import { PublicExposer } from "./public/exposer.js";
import { hostedPixie } from "./public/hosted.js";
import type { PublicProvider } from "./public/providers/types.js";
import { InProcessControl } from "./control/control-api.js";
import { Controller, type RuntimeInfo } from "./control/controller.js";
import { Api } from "./local/api.js";
import { GatewayRoutes } from "./local/events.js";
import { EnvImageRecords } from "./control/env-images.js";
import { ImageService } from "./control/images.js";
import { SqliteStore, sqliteStore } from "./control/store-sqlite.js";
import type { DataProviders } from "./data/types.js";
import { createLogger, type Logger } from "./log.js";
import type { PluginHost } from "./plugins/api.js";
import type { AgentRpc } from "./protocol/jobs.js";
import { systemClock, type Clock, type Exposer, type Upstream } from "./protocol/types.js";
import type { Runtime, StepContext } from "./runtime/types.js";
import { listen } from "./server.js";
import { MigrateProvider } from "./data/migrate.js";
import { PgTemplateProvider } from "./data/pg-template.js";
import { FilePluginHost } from "./plugins/loader.js";
import { LocalGateway } from "./gateway/gateway.js";
import { statePaths } from "./paths.js";
import { startMcpEndpoint, type McpEndpoint } from "./mcp/http.js";
import { ComposeOnHostRuntime } from "./runtime/compose-stack.js";
import { LocalHost, LocalTransport } from "./runtime/local/local-host.js";
import { BuilderPool, BuilderVm } from "./runtime/ec2/builder.js";
import { SsmSweeperProbe } from "./runtime/ec2/sweeper-state.js";
import { SdkEc2Api } from "./runtime/ec2/ec2-api.js";
import { ecrRegistry, SdkEcrApi, type EcrApi } from "./runtime/ec2/ecr.js";
import { Ec2Host } from "./runtime/ec2/ec2-host.js";
import { EnvCompiler } from "./agent/compile.js";
import { EvidenceDir } from "./local/evidence.js";
import { LocalProjects } from "./local/project.js";
import { WorktreeIndex } from "./local/worktrees.js";
import { StepInputs } from "./agent/inputs.js";
import { WorktreeSourceStore } from "./agent/source-store.js";
import { clientConfigOf } from "./config.js";
import { HostedProjects } from "./local/hosted-projects.js";
import { metadataOnlyAudit } from "./local/hosted-audit.js";
import { relayingBuildRequests } from "./local/hosted-images.js";
import { HttpControl, startCheckIns } from "./local/http-control.js";
import { osKeychain, type Keychain } from "./local/keychain.js";
import { Credentials, httpJson, LOGIN, relayKey } from "./local/login.js";
import { routedControl, routedRpc, RoutedOps, Router } from "./local/route.js";
import { IpcError, type StepFn } from "./protocol/ipc.js";
import { RelayClient } from "./relay/client.js";
import type { Wire } from "./relay/session.js";
import { ConnectorLink, dialSession, ExecutorLink } from "./relay/ws.js";
import { publicClientConfig, publicCredentials } from "./local/public-login.js";
import { BuildRequestStore, hostedRecords } from "./agent/build-requests.js";
import { enrolled, I4Client } from "./agent/i4-client.js";
import { ObjectCache } from "./agent/object-cache.js";
import { readEvidence } from "./agent/evidence-files.js";
import { redactedLive, serveStream, type LiveServices } from "./relay/serve.js";
import { acceptSession } from "./relay/session.js";
import type { Job, JobPayloads, JobReport, JobSource } from "./protocol/jobs.js";
import type { RpcTarget } from "./protocol/live.js";
import type { RuntimeHandle } from "./protocol/types.js";
import { loadSpec } from "@pixie/env-spec";
import { BucketEvidence } from "./agent/bucket-evidence.js";
import { SelfUpdate } from "./agent/self-update.js";
import { S3Profile, SdkS3, type ObjectStore } from "./profile/s3.js";
import { executorProfile, stackEc2, type StackSettings } from "./profile/stack.js";
import { ExecutorPins } from "./local/pins.js";
import { TenantSecrets } from "./agent/tenant-secrets.js";
import { executorHostSettings, secretsKey, TenantProjects, tenantImagePrefix, tenantKey, tenantOfKey, type ExecutorOwned } from "./agent/tenants.js";
import { RegistryAccess, sdkRegistryApis, type RegistryAccessApis } from "./runtime/ec2/registry-access.js";
import { S3Images, SWEEP_GAP_MS } from "./runtime/ec2/s3-images.js";
import type { StreamContext } from "./relay/session.js";
import { ExecutorAudit, type LogSink } from "./relay/audit.js";
import { CloudWatchLogSink } from "./runtime/ec2/cloudwatch-logs.js";
import { SdkSecrets, SecretsManagerFiles, type SecretsApi } from "./runtime/ec2/secrets-manager.js";
import { I4_PROTOCOL, StepError } from "./protocol/jobs.js";
import { bundledVersion } from "./version.js";

export { statePaths } from "./paths.js";

/** The operator CLI token's lifetime, and how long before it lapses the daemon replaces it. */
const CLI_TOKEN_TTL_HOURS = 30 * 24;
const CLI_TOKEN_REFRESH_MS = 86_400_000;

export interface DaemonOptions {
  stateDir?: string;
  /** A provider's client for public addresses and the domain its names take (design §9.5); the public listener runs only with one. */
  public?: { provider: PublicProvider; domain: string; port?: number };
  /** The keychain the pixie.ai public sign-in is read from; the OS keychain when absent (design §9.5). */
  publicKeychain?: Keychain;
  config?: OperatorConfig;
  runtimes?: Record<string, Runtime>;
  exposer?: Exposer;
  data?: DataProviders;
  plugins?: PluginHost;
  clock?: Clock;
  log?: Logger;
  tickMs?: number;
  /** The local builder, which builds environments' images and the image API's on this machine's Docker (I7). */
  images?: LocalImageBuilder;
  /** The hosted side's keychain, relay dialer and check-in pace, used when the config has a `hosted` block. */
  hosted?: HostedOptions;
}

export interface Daemon {
  controller: Controller;
  executor: Executor;
  api: Api;
  store: SqliteStore;
  /** The local API's index of each env key's worktree (design §4.4). */
  worktrees: WorktreeIndex;
  server: Server;
  /** The shared MCP endpoint every agent session connects to (design section 5.1). */
  mcp: McpEndpoint;
  /** The hosted client's parts, when the config has a `hosted` block and the machine signed in. */
  hosted: Awaited<ReturnType<typeof startHostedSide>> | null;
  stop(): Promise<void>;
}

export async function startDaemon(opts: DaemonOptions = {}): Promise<Daemon> {
  const stateDir = opts.stateDir ?? defaultStateDir();
  const paths = statePaths(stateDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  for (const d of [paths.envs, paths.evidence, paths.projects]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const cfg = opts.config ?? loadConfig(stateDir);
  const log = opts.log ?? createLogger({ level: (process.env.PIXIE_ENV_LOG_LEVEL as never) ?? "info", file: paths.log });
  const clock = opts.clock ?? systemClock;
  const store = new SqliteStore(paths.db);
  // The control plane reaches its records through the asynchronous Store; one adapter, so transactions take turns.
  const controlStore = sqliteStore(store);
  const local = new ComposeOnHostRuntime(new LocalHost({ envsDir: paths.envs, minFreeMemGb: cfg.limits.local.minFreeMemGb }));
  const runtimes: Record<string, Runtime> = opts.runtimes ?? { [local.kind]: local };
  const gateway = opts.exposer ? null : new LocalGateway({
    port: cfg.gateway.port, domain: cfg.gateway.domain,
    onUpstreamError: (envId) => {
      const env = store.getEnv(envId);
      const rt = env ? runtimes[env.runtime] : undefined;
      if (env?.handle && rt instanceof ComposeOnHostRuntime) rt.forget(env.handle);
    },
  });
  if (gateway) await gateway.listen();
  const workspace = new GitWorkspace();
  const data: DataProviders = opts.data ?? { migrate: new MigrateProvider(), "pg-template": new PgTemplateProvider() };
  const secrets = secretResolver();
  let pluginHost: FilePluginHost | null = null;
  if (!opts.plugins) {
    pluginHost = new FilePluginHost({ stateDir, secret: secrets, log });
    await pluginHost.start(Object.values(cfg.projects).map((p) => ({ project: p.name, file: p.plugin })));
  }
  const plugins: PluginHost = opts.plugins ?? pluginHost!;

  let executor: Executor | null = null;
  const rpc: AgentRpc = {
    exec: (id, t, req) => executor!.exec(id, t, req),
    logs: (id, t, req) => executor!.logs(id, t, req),
    upstream: (id, t): Promise<Upstream> => executor!.upstream(id, t),
    scenarios: (id, t) => executor!.scenarios(id, t),
    sqlDefaults: (id, t) => executor!.sqlDefaults(id, t),
    forward: (id, t, route) => executor!.forward(id, t, route),
  };
  // The executor reads an env's source from the worktree the local API registers, never from a payload (design §5.5).
  const sources = new WorktreeSourceStore(workspace);
  const layout = (runtime: string, envId: string, worktree: string) => runtimes[runtime]!.layout(envId, worktree);
  const compiler = new EnvCompiler({
    projects: () => Object.values(cfg.projects), sources, specFs: workspace.specFs, treeReader: (wt) => workspace.treeReader(wt), layout,
    envsDir: paths.envs, envImagePrefix: cfg.registries.ecr.envPrefix,
    plannedData: (spec, env) => data[spec.provider]?.plannedOutputs?.(spec, env) ?? {},
  });
  const inputs = new StepInputs({ compiler, projects: () => Object.values(cfg.projects), specFs: workspace.specFs, layout });
  // The local API alone reads worktrees; its index of them lives beside the tokens in env.db (design §4.4).
  const worktrees = new WorktreeIndex(store.db, () => clock.now());
  for (const w of worktrees.all()) sources.register(w.envKey, w.worktree);
  const evidence = new EvidenceDir(paths.evidence);
  const localApi = new LocalProjects({
    workspace, projects: () => Object.values(cfg.projects), machineId: cfg.machineId, runtimes: Object.keys(runtimes), sources, worktrees, evidence,
    resolveSecret: secrets, plugins,
  });
  // The public-tunnel exposer (design §9.5): started when the daemon has a provider's client, and driven by the executor.
  let publicX: PublicExposer | null = null;
  // pixie.ai on this machine (design §9.5): the client, its link to the broker, and both of their states.
  let pixie: ReturnType<typeof hostedPixie> | null = null;
  let pixieLink: ConnectorLink | null = null;
  let linkState: { connected: boolean; error?: string; plan?: boolean } | null = null;
  let certState: { connected: boolean; error?: string } | null = null;
  const publicNames = {
    register: (...a: Parameters<PublicExposer["register"]>) => (publicX ?? pixie?.names)?.register(...a),
    unregister: (envId: string) => (publicX ?? pixie?.names)?.unregister(envId),
    setSleeping: (envId: string, sleeping: boolean, wake: boolean) => (publicX ?? pixie?.names)?.setSleeping(envId, sleeping, wake),
  };
  const localBuilder = opts.images ?? new LocalImageBuilder({
    root: paths.builder, recordsDir: paths.builds, run: (argv, o) => new LocalTransport().run(argv, o), secrets,
    ...(cfg.registries.ecr.registry ? { registry: cfg.registries.ecr.registry } : {}),
    // On a machine whose Docker runs in a capped slice, builds' RUN steps escape it unless they name it.
    ...(process.env.PIXIE_ENV_BUILD_CGROUP_PARENT ? { cgroupParent: process.env.PIXIE_ENV_BUILD_CGROUP_PARENT } : {}),
  });
  let controllerRef: Controller | null = null;
  const images = new ImageService({
    store: controlStore, clock,
    rpc: {
      buildContent: (id, region) => executor!.buildContent(id, region), buildLog: (id, r, region) => executor!.buildLog(id, r, region),
      imageCheck: (region, i, f) => executor!.imageCheck(region, i, f), builderStatus: (region, c) => executor!.builderStatus(region, c),
      builderServiceStop: (region, p, n) => executor!.builderServiceStop(region, p, n), builderStop: (region) => executor!.builderStop(region),
    },
    config: {
      ...(cfg.registries.ecr.registry ? { registry: cfg.registries.ecr.registry } : {}), prefixes: cfg.registries.ecr.prefixes, maxParallelBuilds: cfg.limits.maxParallelBuilds,
      projects: () => Object.values(cfg.projects), machineId: cfg.machineId,
    },
    onEnqueued: () => controllerRef?.emit("enqueued"),
    ownsRepo: async (p, localRepo) => !!p.repo && (await workspace.mainRepo(localRepo).catch(() => "")) === (await workspace.realpath(p.repo)),
  });
  const infos: Record<string, RuntimeInfo> = {};
  for (const [k, rt] of Object.entries(runtimes)) infos[k] = { caps: rt.caps, reaps: !!rt.reaper, paths: (id, wt) => rt.layout(id, wt) };
  const controller = new Controller({
    store: controlStore, clock, config: controlConfig(cfg), runtimes: infos, sources,
    publicState: () => publicX?.state() ?? (linkState && !linkState.connected ? linkState : certState && !certState.connected ? certState : linkState),
    pixieDomainOf: () => opts.public?.domain ?? cfg.public.pixie?.domain ?? null,
    // Self-hosted, public addresses need the pixie.ai sign-in, on a paid plan; a test provider handed in needs neither.
    publicReason: () => opts.public ? null
      : !cfg.public.pixie ? { reason: "not_signed_in" as const, hint: "Only the developer can sign this machine in to pixie.ai: raise a blocker asking them to run pixie-env public login in a terminal, and don't run it yourself" }
      : linkState?.plan ? { reason: "plan" as const, hint: "pixie.ai public addresses need a paid plan, and only the developer can change it: raise a blocker asking them to upgrade" } : null,
    reportStatuses: async (key, runId) => {
      const worktree = worktrees.get(key);
      const manifest = evidence.manifest(runId);
      return worktree && manifest ? postStatuses(worktree, manifest as never, evidence.bundlePath(runId)) : [];
    }, rpc,
    images,
  });
  controllerRef = controller;
  executor = new Executor({
    source: controller, directory: controller, agentId: `local:${hostname()}`, runtimes, builder: new ImageApiBuilder({ records: new EnvImageRecords({ images, store: controlStore }), trees: workspace }), data,
    plugins, secrets, evidenceDir: paths.evidence, probe: gatewayProbe, clock, images: localBuilder, inputs, compiler,
    limits: { maxActiveEnvs: cfg.limits.maxActiveEnvs, maxLocalEnvs: cfg.limits.local.maxEnvs, machineId: cfg.machineId },
    maxParallel: cfg.limits.maxParallelJobs, publicExposer: publicNames,
    ...(cfg.verify.playwrightImage ? { playwrightImage: cfg.verify.playwrightImage } : {}),
    onError: (err) => log.error("executor error", { err }),
  });
  gateway?.onWakeRequest((envId) => {
    controller.wake(envId).catch((err) => log.warn("wake on request failed", { envId, err }));
  });
  const pricing = Object.fromEntries(Object.values(cfg.projects).map((p) => [p.name, p.pricing ?? {}]));
  // I12 in process: the local API reaches the control plane only through it (design §4.3).
  const control = new InProcessControl({
    controller, store: controlStore, clock, pricing, images, gateway: controlConfig(cfg).gateway, projects: () => Object.values(cfg.projects), executorId: `local:${hostname()}`,
  });
  const startPublic = async () => {
    if (publicX || !opts.public) return;
    const domain = opts.public.domain;
    const x = new PublicExposer({ port: opts.public.port ?? 7483, provider: opts.public.provider });
    x.onActivity((envId) => void control.activity([envId]).catch((err) => log.warn("public activity failed", { envId, err })));
    x.onWakeRequest((envId) => void controller.wake(envId).catch((err) => log.warn("wake on request failed", { envId, err })));
    await x.start();
    publicX = x;
    // After a restart, the names of every env still serving public routes, from its record (design §9.5).
    for (const env of await controlStore.listEnvs()) {
      if (!env.public_token || env.public_provider !== "pixie" || !["ready", "sleeping"].includes(env.phase)) continue;
      const names = (env.observed.summary?.routes ?? []).filter((r) => r.public).map((r) => ({ route: r.name, hostname: `${r.name}-${env.public_token}.${domain}` }));
      const [desc] = await controller.describe([env.id]);
      if (!names.length || !desc) continue;
      x.register(env.id, names, () => executor!.upstream(env.id, desc.target));
      if (env.phase === "sleeping") x.setSleeping(env.id, true, env.observed.summary?.lifecycle.wakeOnRequest ?? false);
    }
  };
  /** Starts pixie.ai's client from the connector the config names, and registers again the names already served. */
  const startPixie = async () => {
    const p = cfg.public.pixie;
    if (pixie || publicX || opts.public || !p) return;
    try {
      const creds = publicCredentials(await publicClientConfig(p), { keychain: opts.publicKeychain ?? osKeychain(cfg.stateDir), now: () => clock.now() });
      const tls = p.ca ? { ca: p.ca } : {};
      const px = hostedPixie({
        stateDir: cfg.stateDir, log,
        challenge: async (value) => {
          const r = await httpJson("POST", new URL("/v1/publicChallenge", p.control).toString(), { args: [{ connectorId: p.connector, value }] }, { token: await creds.session(), ...tls });
          if (r.status !== 200) throw new Error(`pixie.ai refused the certificate check: ${r.json?.error?.message ?? r.status}`);
        },
        report: (s) => { certState = s; },
        activity: (envIds, wake) => {
          if (envIds.length) void control.activity(envIds).catch((err) => log.warn("public activity failed", { err }));
          for (const id of wake) void controller.wake(id).catch((err) => log.warn("wake on request failed", { envId: id, err }));
        },
      });
      pixie = px;
      pixieLink = new ConnectorLink({ brokerUrl: p.control.replace(/^http/, "ws"), connectorId: p.connector, session: () => creds.session(), ...tls,
        servePublic: (stream, name) => px.serve(stream, name), onState: (s) => { linkState = s; }, onError: (err) => log.debug("pixie.ai link", { err: String(err) }) });
      pixieLink.start();
      for (const env of await controlStore.listEnvs()) {
        if (!env.public_token || env.public_provider !== "pixie" || !["ready", "sleeping"].includes(env.phase)) continue;
        const names = (env.observed.summary?.routes ?? []).filter((r) => r.public).map((r) => ({ route: r.name, hostname: `${r.name}-${env.public_token}.${p.domain}` }));
        const [desc] = await controller.describe([env.id]);
        if (!names.length || !desc) continue;
        px.names.register(env.id, names, () => executor!.upstream(env.id, desc.target));
        if (env.phase === "sleeping") px.names.setSleeping(env.id, true, env.observed.summary?.lifecycle.wakeOnRequest ?? false);
      }
    } catch (err) {
      linkState = { connected: false, error: `starting pixie.ai's client failed: ${String(err)}` };
      log.warn("starting pixie.ai's client failed", { err: String(err) });
    }
  };
  // The hosted service's side, beside the local one, when the config has a `hosted` block (HES-R25). A machine that
  // connected but hasn't signed in serves its local projects, and refuses a call that would go there with why.
  let hosted: Awaited<ReturnType<typeof startHostedSide>> | null = null;
  let hostedDown: { message: string; needsHuman?: string } | undefined;
  if (cfg.hosted) {
    try {
      hosted = await startHostedSide({ ...(opts.hosted ?? {}), stateDir, cfg, clock, log, worktrees, workspace });
    } catch (err) {
      hostedDown = { message: (err as Error).message, ...(err instanceof IpcError && err.needsHuman ? { needsHuman: err.needsHuman } : {}) };
      log.warn("the hosted service's side didn't start", { err: String(err) });
    }
  }
  const router = new Router({
    workspace, projects: () => Object.values(cfg.projects), local: { ops: localApi, control, rpc },
    hosted: hosted ? { ops: hosted.local, control: hosted.control, rpc: hosted.relay } : null, ...(hostedDown ? { hostedDown } : {}),
  });
  const relayed = hosted?.relay;
  // With no hosted block, the local API reaches the local parts directly, as it always has.
  const sides = cfg.hosted ? { control: routedControl(router), rpc: routedRpc(router), local: new RoutedOps(router) } : { control, rpc, local: localApi };
  const api = new Api({
    ...sides, tokens: store, clock, ...(gateway ? { gateway: cfg.gateway } : {}),
    // Secrets are set through envd for the hosted service's projects; a local project's are refs in the config.
    ...(relayed ? { secrets: {
      set: (p: string, n: string, v: Uint8Array, step: StepFn) => (hostedProject(router, p), relayed.secretSet(p, n, v, step)),
      list: (p: string, step: StepFn) => (hostedProject(router, p), relayed.secretList(p, step)),
      remove: (p: string, n: string, step: StepFn) => (hostedProject(router, p), relayed.secretRemove(p, n, step)),
    } } : {}),
    log,
    publicLogin: async () => {
      cfg.public = loadConfig(cfg.stateDir).public;
      if (!cfg.public.pixie) throw new IpcError("invalid", "the config names no pixie.ai connector: run pixie-env public login");
      await startPixie();
      // Envs that asked for public access before the sign-in compile again with their public names.
      await controller.publicChanged();
      return { connector: cfg.public.pixie.connector, domain: cfg.public.pixie.domain };
    },
    approveGate: async (project, scenario, sha) => {
      await writeGateApproval(paths.config, project, scenario, sha);
      const p = cfg.projects[project];
      if (p) p.gates = { ...p.gates, [scenario]: { specSha256: sha } };
    },
  });

  // The operator's CLI token has a TTL like every token (design §14.1). The daemon replaces it, and
  // revokes the old one, at start and whenever it has less than a day left, so the operator never sees it lapse.
  const refreshCliToken = () => {
    let current = "";
    try { current = readFileSync(paths.cliToken, "utf8").trim(); } catch { /* none yet */ }
    const expiresAt = current ? api.tokenExpiry(current) : null;
    if (expiresAt !== null && expiresAt - clock.now() > CLI_TOKEN_REFRESH_MS) return;
    const { token } = api.mint({ principal: `user:${cfg.owner}`, envs: "all", verbs: "admin" }, CLI_TOKEN_TTL_HOURS);
    writeFileSync(paths.cliToken, token + "\n", { mode: 0o600 });
    if (current) api.revoke(current);
  };
  refreshCliToken();

  // The shared MCP endpoint acts with an agent-scoped token in mcp.token, read by `pixie-env mcp-headers`;
  // a restart replaces it and revokes the one before. It has the CLI token's TTL (design §14.1): with
  // less than a day left the daemon writes a new one and lets the old one lapse, so open sessions keep theirs.
  const mintMcpToken = () => writeFileSync(paths.mcpToken, api.mint({ principal: `user:${cfg.owner}`, envs: "own", verbs: "agent" }, CLI_TOKEN_TTL_HOURS).token + "\n", { mode: 0o600 });
  if (existsSync(paths.mcpToken)) api.revoke(readFileSync(paths.mcpToken, "utf8").trim());
  mintMcpToken();
  const refreshMcpToken = () => {
    const expiresAt = api.tokenExpiry(readFileSync(paths.mcpToken, "utf8").trim());
    if (expiresAt === null || expiresAt - clock.now() <= CLI_TOKEN_REFRESH_MS) mintMcpToken();
  };
  const mcp = await startMcpEndpoint({ api, port: cfg.mcp.port });

  const server = await listen(api, paths.socket, log);
  writeFileSync(paths.pid, String(process.pid), { mode: 0o600 });
  // The local API registers routes from the control plane's events, replayed from the first (design §5.9).
  const gatewayRoutes = new GatewayRoutes({ control, exposer: opts.exposer ?? gateway!, rpc, clock, onError: (err) => log.warn("gateway routes failed", { err }) });
  gatewayRoutes.start();
  // The hosted service's environments' routes, on the same gateway, from its own events and through the relay.
  const hostedRoutes = hosted ? new GatewayRoutes({ control: hosted.control, exposer: opts.exposer ?? gateway!, rpc: hosted.relay, clock, onError: (err) => log.warn("gateway routes failed", { err }) }) : null;
  hostedRoutes?.start();
  executor.start();
  await startPublic();
  await startPixie();
  let lastPrune = 0;
  const tick = setInterval(() => {
    controller.tick().catch((err) => log.error("tick failed", { err }));
    try {
      store.pruneAudit(clock.now() - cfg.audit.retainDays * 86_400_000);
      refreshCliToken();
      refreshMcpToken();
      if (clock.now() - lastPrune >= 86_400_000) {
        lastPrune = clock.now();
        void localBuilder.prune(lastPrune).catch((err) => log.warn("pruning old builds failed", { err }));
      }
    } catch (err) {
      log.error("tick failed", { err });
    }
  }, opts.tickMs ?? 30_000);
  await controller.tick();
  log.info("envd started", { socket: paths.socket, gateway: gateway ? `127.0.0.1:${gateway.port}` : "external", mcp: mcp.url, runtimes: Object.keys(runtimes),
    ...(hosted ? { hosted: hosted.url, org: hosted.org } : {}) });

  return {
    controller, executor, api, store, server, mcp, worktrees, hosted,
    async stop() {
      clearInterval(tick);
      await mcp.close();
      gatewayRoutes.stop();
      hostedRoutes?.stop();
      await hosted?.stop();
      pluginHost?.stop();
      await gateway?.close();
      await publicX?.stop();
      pixieLink?.stop();
      await pixie?.stop();
      await executor!.stop();
      await new Promise<void>((r) => server.close(() => r()));
      store.close();
    },
  };
}

/** Refuses a secret call on a local project, whose secrets are refs in the config, as a self-hosted envd does. */
function hostedProject(router: Router, project: string): void {
  if (router.isLocalProject(project)) throw new IpcError("invalid", "secrets are set through envd only on a hosted service; here they are refs in ~/.pixie-env/config.yaml, under projects.<name>.secrets");
}

/** Pins a gate's hash in config.yaml, keeping the rest of the file as written. */
export async function writeGateApproval(configPath: string, project: string, scenario: string, sha: string): Promise<void> {
  const { readFile, writeFile } = await import("node:fs/promises");
  const { parseDocument } = await import("yaml");
  const text = await readFile(configPath, "utf8").catch(() => "");
  const doc = parseDocument(text);
  if (!doc.hasIn(["projects", project])) throw new Error(`project ${project} is not in ${configPath}`);
  doc.setIn(["projects", project, "verify", "gates", scenario, "spec_sha256"], sha);
  await writeFile(configPath, doc.toString(), { mode: 0o600 });
}

/** Commit statuses through `gh api`, one per scenario; none for a dirty tree (design §5.12). */
async function postStatuses(worktree: string, manifest: import("@pixie/verify").EvidenceManifest, bundlePath: string): Promise<string[]> {
  const { GhCommitStatusReporter, statusReports } = await import("@pixie/verify");
  const t = new LocalTransport();
  const run = (argv: string[]) => t.run(argv, { cwd: worktree, timeoutMs: 60_000 });
  if (manifest.fingerprint.dirty) return [];
  const repo = await run(["gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
  if (repo.code !== 0) throw new Error(`gh repo view: ${repo.stderr.trim()}`);
  const reporter = new GhCommitStatusReporter(run);
  const refs: string[] = [];
  for (const r of statusReports(manifest, repo.stdout.trim(), bundlePath)) refs.push((await reporter.report(r)).ref);
  return refs;
}

// ---- the hosted side (design §4.2, docs/hosted-envd-service) -----------------------------------------
/**
 * The hosted client's parts, which `startDaemon` starts beside the local ones when the config has a `hosted` block:
 * I12 over HTTPS to the organization's control plane (CLD-10), I5 through the relay to the executor, and
 * `HostedProjects` for the worktrees that run there. The machine checks in every 10 minutes, so its environments'
 * holds keep moving (HOLD-10).
 */
export interface HostedOptions {
  keychain?: Keychain;
  /** The relay's websocket to an executor; by default through the broker, as the signed-in member. */
  dial?: (brokerUrl: string, executorId: string, session: string) => Promise<Wire>;
  checkInMs?: number;
}

async function startHostedSide(o: HostedOptions & { stateDir: string; cfg: OperatorConfig; clock: Clock; log: Logger; worktrees: WorktreeIndex; workspace: GitWorkspace }) {
  const { stateDir, clock, log } = o;
  const paths = statePaths(stateDir);
  const cfg = clientConfigOf(o.cfg);
  if (!cfg.machineId) throw new IpcError("invalid", `this machine hasn't signed in to ${cfg.control.url}: run pixie-env login`, LOGIN);
  const keychain = o.keychain ?? osKeychain(stateDir);
  const key = await relayKey(keychain);
  if (!key) throw new IpcError("invalid", `this machine has no relay key for ${cfg.control.url}: run pixie-env connect`, "run: pixie-env connect <address>");
  const creds = new Credentials(cfg, { keychain, now: () => clock.now() });
  // I12 over HTTPS (CLD-10), as the signed-in member.
  const http = new HttpControl({ url: cfg.control.url, session: () => creds.session(), ...(cfg.ca ? { ca: cfg.ca } : {}) });
  const dial = o.dial ?? ((broker: string, id: string, session: string) => dialSession(broker, id, session, cfg.ca ? { ca: cfg.ca } : {}));
  // A machine that connected to a service pins each executor's key the first time the control plane reports it.
  const pins = new ExecutorPins(paths.config);
  const relay = new RelayClient({
    control: http, key, pinned: () => pins.pinned(), now: () => clock.now(), sawKey: (id: string, fp: string) => pins.saw(id, fp),
    dial: async (broker, id) => dial(broker, id, await creds.session()),
  });
  relay.start();
  // Every answer to "where does this project run" reaches the relay client, which follows a project that moved.
  const placing: HttpControl = Object.create(http);
  placing.resolve = async (req) => {
    const r = await http.resolve(req);
    relay.placed(r.project, r.executor);
    return r;
  };
  // RLY-15: an image build's request goes to the executor through the relay before I12 queues it, to the executor
  // the project runs on now.
  // Design §14.2: the hosted audit learns who did what to which env, never a call's arguments.
  const control = metadataOnlyAudit(relayingBuildRequests(placing, async (project, hash, req) => {
    await placing.resolve({ project });
    return relay.pushBuildRequest(project, hash, req);
  }));
  // Machine hooks load this machine's own plugins; their secrets resolve env:, keychain: and file: only (ACX-17).
  const machineHooks = new FilePluginHost({ stateDir, secret: secretResolver(), log });
  const hooked = new Set<string>();
  const plugins = Object.assign(machineHooks, {
    ensure: async (project: string) => {
      if (hooked.has(project) || !/^[a-z0-9][a-z0-9._-]*$/i.test(project)) return;
      hooked.add(project);
      await machineHooks.start([{ project, file: join(stateDir, "projects", project, "plugin.ts") }]);
    },
  });
  const local = new HostedProjects({
    workspace: o.workspace, control, worktrees: o.worktrees, machineId: cfg.machineId, evidenceDir: paths.evidence, projects: cfg.projects, plugins,
    onPush: (p) => log.info("source push", p),
    relay: { syncPlan: (p) => relay.syncPlan(p), sourceKnown: (p, c) => relay.sourceKnown(p, c), pushSource: (p, h, pack) => relay.pushSource(p, h, pack),
      evidence: (e, t, r) => relay.evidence(e, t, r) },
  });
  // HOLD-10: the control plane computes this machine's environments' holds from its check-ins.
  const stopCheckIns = startCheckIns(control, () => clock.now(), (err) => log.warn("check-in failed", { err }), o.checkInMs);
  return {
    control, relay, local, url: cfg.control.url, org: cfg.control.org,
    async stop() {
      stopCheckIns();
      machineHooks.stop();
      await relay.stop();
    },
  };
}

/**
 * The client role of a `mode: client` config, kept as a thin call into `startDaemon`, which reads that file as a
 * hosted block with no local projects.
 */
export interface ClientRoleOptions extends HostedOptions {
  stateDir?: string;
  clock?: Clock;
  log?: Logger;
  exposer?: Exposer;
}

export async function startClientRole(o: ClientRoleOptions = {}) {
  const { stateDir, clock, log, exposer, ...hosted } = o;
  const d = await startDaemon({ ...(stateDir ? { stateDir } : {}), ...(clock ? { clock } : {}), ...(log ? { log } : {}), ...(exposer ? { exposer } : {}), hosted });
  return { ...d, control: d.hosted?.control, relay: d.hosted?.relay, local: d.hosted?.local };
}

// ---- the executor role (design §4.2, §13.5) ----------------------------------------------------------

export interface ExecutorRoleOptions {
  executorId: string;
  /** The control plane's I12 URL; I4 is on its port 8443 unless `i4Url` names it. */
  control: string;
  i4Url?: string;
  enrollToken?: string;
  /** Reads the operator profile from this directory instead of S3 (design §4.2), for tests. */
  profileDir?: string;
  /** /var/lib/pixie-executor by default. */
  stateDir?: string;
  region?: string;
  accountId?: string;
  /** The stack's outputs, from /etc/pixie-executor.env: its bucket, key, log group, VM network and release (ACX-1). */
  stack?: StackSettings;
  /** A CA to trust for the control plane and the broker beyond the system's. */
  ca?: string;
  /** Records the relay key's fingerprint where the stack's output reads it. */
  publish?: (fingerprint: string) => Promise<void>;
  runtimes?: Record<string, Runtime>;
  data?: DataProviders;
  clock?: Clock;
  log?: Logger;
  claimWaitMs?: number;
  /** The I4 protocol this executor speaks; this release's by default, an older one for an executor behind (tests). */
  protocol?: number;
  /** Stand-ins for the stack's AWS services, in tests: its bucket, Secrets Manager and log group. */
  aws?: { bucket?: ObjectStore; secrets?: SecretsApi; audit?: LogSink; registry?: RegistryAccessApis; registryBucket?: ObjectStore; ecr?: Pick<EcrApi, "deleteRepositories"> };
  /** How often the bucket's profile is checked for changes, and how long to wait for a first one. */
  profilePollMs?: number;
  /** The installer self-update hands a version to; by default /opt/pixie-executor/install-release.sh. */
  install?: (version: string) => Promise<void>;
}

/**
 * The ssh the account executor runs for a member's `pixie-env ssh` (RLY-19), whose output the relay carries as one
 * stream. A shell gets a terminal (-tt); a command doesn't (-T), as `ssh host cmd` self-hosted: with a terminal the
 * command's output came back with CRLF line ends and ssh's own "Shared connection ... closed." after it (live run 1).
 */
export function executorSshArgv(envsDir: string, envId: string, argv: string[]): string[] {
  return ["ssh", "-F", join(envsDir, envId, "ssh", "config"), argv.length ? "-T" : "-tt", "pixie-env", ...(argv.length ? ["--", ...argv] : [])];
}

/** The plugin host of an executor that runs no organization's code: it has no plugin for any project. */
const NO_PLUGINS = { get: () => null, context: () => ({}) } as unknown as PluginHost;

/** The I4 URL beside a control plane: its host on port 8443. */
export const i4UrlOf = (control: string): string => { const u = new URL(control); if (!u.port) u.port = "8443"; return u.origin; };

/**
 * The executor: serves the organizations its control plane sends it work for as tenants (`executor.tenants`), claims
 * their jobs over I4, runs them on its account's runtimes, and serves I5 to members' machines through the relay,
 * checking the grant on every session (RLY-1). With a stack its profile comes from the stack's bucket and reloads on
 * change (ACX-3), its keys and every environment's live in Secrets Manager (ACX-4), it audits I5 calls to the stack's
 * log group (ACX-6), writes verifier results to the bucket (ACX-16) and updates itself to signed releases (ACX-7).
 */
export async function startExecutorRole(o: ExecutorRoleOptions) {
  const stateDir = o.stateDir ?? process.env.PIXIE_EXECUTOR_HOME ?? "/var/lib/pixie-executor";
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const keys = join(stateDir, "keys");
  const stack = o.stack;
  const log = o.log ?? createLogger({ level: (process.env.PIXIE_ENV_LOG_LEVEL as never) ?? "info" });
  const clock = o.clock ?? systemClock;
  const region0 = o.region ?? stack?.region ?? process.env.PIXIE_REGION;
  const smApi = o.aws?.secrets ?? (stack && region0 ? new SdkSecrets({ region: region0, ...(stack.kmsKeyArn ? { kmsKeyId: stack.kmsKeyArn } : {}) }) : undefined);
  const keyFiles = smApi ? new SecretsManagerFiles({ api: smApi, executorId: o.executorId }) : undefined;
  const bucket = o.aws?.bucket ?? (stack ? new SdkS3({ bucket: stack.bucket, region: stack.region, ...(stack.kmsKeyArn ? { kmsKeyId: stack.kmsKeyArn } : {}) }) : undefined);
  // The profile: a directory in tests, else the copy of the stack's bucket's profile/ prefix (ACX-3).
  const profileDir = o.profileDir ?? join(stateDir, "profile");
  const load = () => executorProfile(loadConfig(profileDir), stack);
  let reloadNow: () => Promise<void> = async () => {};
  const s3profile = !o.profileDir && bucket ? new S3Profile({ store: bucket, dir: profileDir, ...(o.profilePollMs ? { pollMs: o.profilePollMs } : {}),
    onChange: () => reloadNow(), onError: (err) => log.warn("reading the profile from the bucket failed", { err: String(err) }) }) : null;
  if (s3profile) await s3profile.sync().catch((err) => log.warn("reading the profile from the bucket failed", { err: String(err) }));
  let cfg = (() => { try { return load(); } catch { return null; } })();
  const caps = { runtimes: o.runtimes ? Object.keys(o.runtimes) : ["ec2"], maxParallel: cfg?.limits.maxParallelJobs ?? 8 };
  const region = region0 ?? "us-east-2";
  const i4Url = o.i4Url ?? i4UrlOf(o.control);
  // Enrollment and the relay key's fingerprint come first: the stack waits for the fingerprint, and the admin pushes
  // the profile only after the stack is up.
  const e = await enrolled({ dir: keys, executorId: o.executorId, i4Url, ...(o.enrollToken ? { token: o.enrollToken } : {}), accountId: o.accountId ?? stack?.accountId ?? process.env.PIXIE_ACCOUNT_ID ?? "unknown",
    region, caps, ...(o.ca ? { ca: o.ca } : {}), ...(o.publish ? { publish: o.publish } : {}), ...(keyFiles ? { keep: keyFiles } : {}) });
  // It waits until the profile, or the stack's tenant settings, give it its tenant limits; without a bucket to wait
  // on, a profile that doesn't load is the error to report.
  const serves = (c: OperatorConfig | null) => !!c?.executor.tenants;
  while (!serves(cfg)) {
    if (!s3profile) {
      cfg = load();
      if (!serves(cfg)) throw new Error("config: an executor serves tenants: its profile needs executor.tenants");
      break;
    }
    log.info("waiting for the stack's tenant settings, or executor.tenants in the profile in its bucket", { bucket: stack?.bucket });
    await new Promise((r) => setTimeout(r, o.profilePollMs ?? 30_000));
    await s3profile.sync().catch((err) => log.warn("reading the profile from the bucket failed", { err: String(err) }));
    try { cfg = load(); } catch (err) { log.warn("the operator profile doesn't load", { err: String(err) }); }
  }
  let profile: OperatorConfig = cfg!;
  // This executor serves every organization its control plane sends it work for: it has no project of its own, and
  // makes each organization's from the profile's limits, known by organization and name together.
  const tenants = new TenantProjects({ limits: () => profile.executor.tenants!, ec2: () => (stack ? stackEc2(stack) : { region }) });
  // Each organization's projects' secrets, which its members set through the relay: values in Secrets Manager under
  // the organization's own path, names in the stack's bucket.
  const tenantSecrets = smApi && bucket ? new TenantSecrets({ executorId: o.executorId, secrets: smApi, store: bucket }) : null;
  const settingsOf = (name: string | undefined) => (name === undefined ? undefined : tenants.get(name));
  const allProjects = () => tenants.all();
  /** An environment's slug as this executor keys it: with its organization, since a slug is unique only within one. */
  const slugKey = (tenant: string | undefined, slug: string) => (tenant ? tenantKey(tenant, slug) : slug);
  const update = stack?.release ? new SelfUpdate({
    release: stack.release, current: executorVersion(), log: (msg, data) => log.info(msg, data),
    fetchText: async (url) => (await readRelease(url, stack.region)).trim(),
    install: o.install ?? ((v) => runInstaller(stack.release!, v)),
  }) : null;
  const protocol = o.protocol ?? I4_PROTOCOL;
  const i4 = new I4Client({ url: i4Url, cert: e.cert, key: e.key, ...(o.ca ? { ca: o.ca } : {}), protocol, onNewerProtocol: (p) => update?.onProtocol(p, protocol) });
  const secrets = secretResolver(smApi ? { awsSm: (name) => smApi.get(name) } : {});
  const apis = new Map<string, SdkEc2Api>();
  const ec2Api = (r: string) => {
    if (!apis.has(r)) apis.set(r, new SdkEc2Api({ region: r }));
    return apis.get(r)!;
  };
  const sweeper = { probe: new SsmSweeperProbe(undefined, stack?.sweeperParameter), skipRegions: profile.sweeper.skipRegions };
  // Images live in the stack's registry bucket, each organization's in its own folder, behind a registry each VM runs
  // on its loopback. No VM's role reaches the bucket: each VM's registry gets credentials for its own organization's
  // folder, from a session of the stack's registry role (docs/hosted-envd-service/s3-registry.md).
  const registryAccess = stack?.registryBucket
    ? new RegistryAccess({
      apis: o.aws?.registry ?? sdkRegistryApis(region), roleArn: `arn:aws:iam::${stack.accountId}:role/pixie-env-registry-${o.executorId}`,
      bucket: stack.registryBucket, region: stack.region, now: () => clock.now(),
    }) : null;
  const images = stack?.registryBucket
    ? new S3Images({ store: o.aws?.registryBucket ?? new SdkS3({ bucket: stack.registryBucket, region: stack.region }), prefix: profile.registries.ecr.envPrefix })
    : null;
  const pullGrant = registryAccess
    ? async (h: RuntimeHandle) => { const t = (h as { tenant?: unknown }).tenant; return typeof t === "string" ? registryAccess.for(t, "pull") : null; }
    : undefined;
  // Each env's SSH key and pinned host key, on disk and, with a stack, in Secrets Manager (ACX-4).
  const envsDir = join(keys, "envs");
  const runtimes: Record<string, Runtime> = o.runtimes ?? {
    ec2: new ComposeOnHostRuntime(new Ec2Host({ envsDir, api: ec2Api, local: new LocalTransport(), sweeper, ...(keyFiles ? { keyFiles } : {}) }), pullGrant ? { registry: pullGrant } : {}),
  };
  const workspace = new GitWorkspace();
  const sources = new ObjectCache({
    root: join(stateDir, "sources"), now: () => clock.now(),
    served: async () => new Set([...slugs.values()].map((x) => x.treeId).filter((t): t is string => !!t)),
  });
  const layout = (runtime: string, envId: string, worktree: string) => runtimes[runtime]!.layout(envId, worktree);
  const evidenceDir = join(stateDir, "evidence");
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  const bucketEvidence = bucket ? new BucketEvidence({ store: bucket, dir: evidenceDir }) : null;
  const compiler = new EnvCompiler({
    projects: allProjects, sources, specFs: workspace.specFs, treeReader: (wt) => workspace.treeReader(wt), layout,
    envsDir: join(stateDir, "envs"), plannedData: () => ({}),
    // Each organization's images go under a prefix of its own, which its builds may push to and its VMs pull from.
    envImagePrefix: (key) => tenantImagePrefix(profile.registries.ecr.envPrefix, tenantOfKey(key)),
  });
  const inputs = new StepInputs({ compiler, projects: allProjects, specFs: workspace.specFs, layout });
  const buildRequests = new BuildRequestStore(join(stateDir, "build-requests"), bucket);
  // The executor's own env builds keep their requests here too: the control plane's job carries none.
  const records = hostedRecords(i4, buildRequests, async (repo, tag, digest) => !images || (await images.tagDigest(repo, tag)) === digest);

  // Each env's runtime and host by slug, from the jobs this executor claims, for readiness probes without a gateway.
  const slugs = new Map<string, { runtime: string; handle: RuntimeHandle | null; treeId?: string }>();
  const machineTags = (p: ExecutorOwned, tenant?: string) => executorHostSettings(p, { executorId: o.executorId, ...(tenant ? { tenant } : {}), tenants });
  /**
   * A tenant's job as the executor works on it: its project known by organization and name together, and a reap scan
   * limited to that organization's resources under this executor's own id. The host's own `project`, its tags and
   * what the executor reports keep the plain name, which the control plane matches instances to projects by.
   */
  const forTenant = (job: Job): void => {
    if (!job.tenant) throw new StepError({ code: "policy", message: "this executor serves several organizations, and the job names none", retryable: false });
    const p = job.payload as { project?: string; machineId?: string; scope?: { tenant?: string } };
    if (job.kind === "reap_scan") {
      p.machineId = o.executorId;
      if (p.scope) p.scope.tenant = job.tenant;
    } else if (job.kind !== "image_build" && typeof p.project === "string") {
      tenants.ensure(job.tenant, p.project);
      p.project = tenantKey(job.tenant, p.project);
    }
  };
  const source: JobSource = {
    claim: async (agentId, c, waitMs) => {
      const job = await i4.claim(agentId, c, waitMs);
      if (!job) return null;
      const p = job.payload as { slug?: string; runtime?: string; handle?: RuntimeHandle | null; source?: { treeId: string } | null };
      try {
        // The job's project compiles with the secrets its organization has set, read before the job starts.
        const named = (job.payload as { project?: unknown }).project;
        if (tenantSecrets && job.tenant && typeof named === "string" && job.kind !== "image_build" && job.kind !== "reap_scan") {
          tenants.setSecrets(job.tenant, named, await tenantSecrets.refs(job.tenant, named));
        }
        forTenant(job);
        machineTags(p as never, job.tenant);
      } catch (err) {
        // A job this executor may not run as asked ends here, with the reason, and never holds its lease.
        const error = err instanceof StepError ? err.error : { code: "internal" as const, message: String(err), retryable: false };
        await i4.report({ jobId: job.id, agentId, status: "failed", events: [{ at: clock.now(), level: "error", msg: `${job.kind} failed: ${error.message}` }], error });
        return null;
      }
      if (p.slug && p.runtime) {
        const key = slugKey(job.tenant, p.slug);
        slugs.set(key, { runtime: p.runtime, handle: p.handle ?? slugs.get(key)?.handle ?? null, ...(p.source ? { treeId: p.source.treeId } : {}) });
      }
      claimed.set(job.id, job);
      return job;
    },
    report: async (r: JobReport) => {
      const job = claimed.get(r.jobId);
      const slug = (job?.payload as { slug?: string } | undefined)?.slug;
      const key = slug ? slugKey(job?.tenant, slug) : undefined;
      if (key && r.observed?.handle !== undefined) slugs.set(key, { ...slugs.get(key)!, handle: r.observed.handle });
      if (r.status !== "progress") claimed.delete(r.jobId);
      return i4.report(r);
    },
  };
  const claimed = new Map<string, Job>();
  /** A route URL, http://<route>.<slug>.<domain>:<port>/path, at the env's own upstream: the executor has no gateway. */
  const viaUpstream = async (url: string, tenant?: string): Promise<string | null> => {
    const u = new URL(url);
    const slug = u.hostname.split(".")[1] ?? "";
    const known = slugs.get(slugKey(tenant, slug));
    const rt = known?.handle ? runtimes[known.runtime] : undefined;
    if (!rt || !known?.handle) return null;
    const up = await rt.upstream(known.handle);
    return `http://${u.hostname}:${up.port}${u.pathname}${u.search}`;
  };
  const probe = async (url: string, signal: AbortSignal, ctx?: { tenant?: string }): Promise<number> => {
    const at = await viaUpstream(url, ctx?.tenant);
    return at ? gatewayProbe(at, signal) : 0;
  };
  // The verifier's HTTP requests go the same way (a verify run's http scenarios).
  const envFetch = async (url: string, init?: RequestInit, ctx?: { tenant?: string }): Promise<Response> => {
    const at = await viaUpstream(url, ctx?.tenant);
    if (!at) throw new Error(`no upstream for ${new URL(url).host} on this executor`);
    return gatewayFetch(at, init);
  };
  const data: DataProviders = o.data ?? { migrate: new MigrateProvider(), "pg-template": new PgTemplateProvider() };
  const vmBuilders = new Map<string, VmImageBuilder>();
  /** The builder each organization last asked for, so a call outside a job reaches the same one. */
  const askedBuilders = new Map<string, NonNullable<JobPayloads["image_build"]["builderParams"]>>();
  // One pool of stopped builder VMs for every organization: a pool VM belongs to none until a build takes it (GH-983).
  const pool = registryAccess ? new BuilderPool(new BuilderVm({
    buildersDir: join(keys, "builders", "pool"), machineId: o.executorId, api: ec2Api, local: new LocalTransport(), sweeper,
    ...(keyFiles ? { keyFiles } : {}), keysAs: "pool",
  })) : undefined;
  const vmBuilder = (r: string, tenant?: string, asked?: JobPayloads["image_build"]["builderParams"]): VmImageBuilder | null => {
    const base = profile.builders[r];
    const registry = profile.registries.ecr.registry;
    if (!base || !registry || !registryAccess || !images) return null;
    // Each organization has a builder VM, keys and build records of its own, so a build id from another finds nothing
    // here and no organization's Dockerfile runs beside another's. A build that names no organization has no builder.
    if (!tenant) return null;
    const k = `${tenant}:${r}`;
    if (asked && JSON.stringify(asked) !== JSON.stringify(askedBuilders.get(k))) {
      askedBuilders.set(k, asked);
      vmBuilders.delete(k);
    }
    if (!vmBuilders.has(k)) {
      const params = tenants.builderParams(base, askedBuilders.get(k));
      vmBuilders.set(k, new VmImageBuilder({
        vm: new BuilderVm({
          buildersDir: join(keys, "builders", tenant), machineId: o.executorId, api: ec2Api, local: new LocalTransport(), sweeper,
          ...(keyFiles ? { keyFiles } : {}), tenant, ...(pool ? { pool } : {}),
        }),
        params, recordsDir: join(stateDir, "builds", tenant), secrets, registry, images,
        registryGrant: () => registryAccess.for(tenant, "push"),
      }));
    }
    return vmBuilders.get(k)!;
  };
  // The limits object the executor holds is updated in place when the profile changes.
  const limits = { maxActiveEnvs: profile.limits.maxActiveEnvs, maxLocalEnvs: profile.limits.local.maxEnvs, machineId: o.executorId };
  // pixie.ai's public addresses on this executor (design §9.5): started with the first public names a job brings, whose
  // domain, `<executor id>.<pixie domain>`, names the certificate. The certificate is renewed when due, every 12 hours.
  const pixie = hostedPixie({
    stateDir, log,
    challenge: (v) => i4.publicChallenge(v),
    report: (s) => void i4.publicState(s).catch((err) => log.warn("reporting the pixie.ai client's state failed", { err: String(err) })),
    activity: (envIds, wake) => void i4.activity(envIds, wake).catch((err) => log.warn("public activity failed", { err: String(err) })),
  });
  const executor = new Executor({
    source, directory: i4, agentId: o.executorId, runtimes, builder: new ImageApiBuilder({ records, trees: workspace }), data, plugins: NO_PLUGINS,
    secrets, evidenceDir, probe, fetch: envFetch, clock, builders: vmBuilder, inputs, compiler, buildRequests, ...(o.claimWaitMs ? { claimWaitMs: o.claimWaitMs } : {}),
    ...(bucketEvidence ? { evidenceSink: (runId: string) => bucketEvidence.upload(runId) } : {}),
    limits, maxParallel: profile.limits.maxParallelJobs, publicExposer: pixie.names,
    ...(tenantSecrets ? { secretsSetBy: "relay" as const } : {}),
    purgeTenant: async (tenant: string, ctx: StepContext) => {
      // What an organization keeps here besides its environments' instances, which their own jobs removed. Its builder
      // goes first, in every region, and now: left to the account's sweeper, it would stay for its plan's hold, a
      // week on Enterprise (#625). A retry finds only what is left.
      let builderVms = 0, builderDisks = 0;
      for (const region of Object.keys(profile.builders)) {
        const removed = await vmBuilder(region, tenant)?.remove(ctx);
        builderVms += removed?.vms ?? 0;
        builderDisks += removed?.disks ?? 0;
      }
      // Its images: its registry folder, and the ECR repositories builds pushed to before GH-1160 until they expire.
      const ecr = o.aws?.ecr ?? (stack?.ecrRegistry ? new SdkEcrApi({ region: ecrRegistry(stack.ecrRegistry)!.region, imageDays: profile.registries.ecr.imageDays }) : null);
      const secrets = tenantSecrets ? await tenantSecrets.purge(tenant) : 0;
      const repositories = (await ecr?.deleteRepositories?.(tenantImagePrefix(profile.registries.ecr.envPrefix, tenant))) ?? 0;
      const imageObjects = (await images?.deleteFolder(tenant)) ?? 0;
      const source = sources.purge(`${tenant}.`);
      // Its builder's SSH keys, kept as a secret per region and on this disk, which removing its builder VM leaves.
      let builderKeys = 0;
      for (const region of Object.keys(profile.builders)) {
        if (keyFiles) { await keyFiles.remove(`builders/${tenant}/${region}/ssh`); builderKeys++; }
        vmBuilders.delete(`${tenant}:${region}`);
        askedBuilders.delete(`${tenant}:${region}`);
      }
      rmSync(join(keys, "builders", tenant), { recursive: true, force: true });
      return { secrets, repositories, imageObjects, source, builderVms, builderDisks, builderKeys, projects: tenants.forget(tenant) };
    },
    pushGuard: (tenant: string | undefined, repo: string) => {
      if (!tenant) throw new StepError({ code: "policy", message: "this executor serves several organizations, and the build names none", retryable: false });
      tenants.checkPush(profile.registries.ecr.envPrefix, tenant, repo);
    },
    onError: (err) => log.error("executor error", { err }),
    // Once per reason, with no stack: the claim loop then asks again at most every ten minutes (GH-681).
    onRevoked: (err, why) => log.error(`the control plane refuses this executor: ${why === "deleted"
      ? "its account no longer exists, so the service has removed this executor" : "its account was disconnected"} (${(err as Error).message}). `
      + "It will ask again every 10 minutes; this stack runs nothing more and can be deleted.", { executorId: o.executorId }),
  });
  const targets = new Map<string, RpcTarget>();
  /** An environment's record metadata, asked of the control plane among `tenant`'s environments when one is named. */
  const targetOf = async (envId: string, tenant?: string): Promise<RpcTarget | null> => {
    const k = tenant ? tenantKey(tenant, envId) : envId;
    const [desc] = await i4.describe([envId], tenant).catch(() => []);
    if (desc) targets.set(k, desc.target);
    return desc?.target ?? targets.get(k) ?? null;
  };
  const services: LiveServices = {
    target: (envId) => targetOf(envId),
    ...redactedLive(executor, (p) => executor.secretValues(p)), upstream: (id, t) => executor.upstream(id, t),
    scenarios: (id, t) => executor.scenarios(id, t), forward: (id, t, r) => executor.forward(id, t, r), sqlDefaults: (id, t) => executor.sqlDefaults(id, t),
    syncPlan: async (project) => {
      const p = settingsOf(project);
      if (!p) throw new Error(`not_found: project ${project} isn't one this executor serves`);
      // The spec of the tree this executor last saw for the project.
      const latest = sources.latest(project);
      const spec = latest ? await loadSpec({ repoRoot: (await sources.checkout(project, "plan", latest)).dir }, workspace.specFs).catch(() => null) : null;
      return { shipIgnored: spec?.xenv.sync.shipIgnored ?? [], exclude: spec?.xenv.sync.exclude ?? [], runtimes: { ...(p.runtimes.default ? { default: p.runtimes.default } : {}), allowed: p.runtimes.allowed },
        specDigest: null };
    },
    sourceKnown: (p, c) => sources.sourceKnown(p, c), pushSource: (p, h, pack) => sources.pushSource(p, h, pack),
    pushBuildRequest: async (h, r) => buildRequests.putRelayed(h, r),
    // RLY-13: hosted, a run's files come from the stack's bucket; without one, from this executor's result directory.
    evidence: async (envId, runId) => bucketEvidence ? bucketEvidence.read(envId, runId) : readEvidence(evidenceDir, envId, runId),
    images: executor,
    sshArgv: async (envId, _t, argv) => executorSshArgv(envsDir, envId, argv),
  };
  /**
   * The live services as one tenant's stream may use them: projects known by organization and name together, the
   * organization's own build records, and environments looked up among its own. The stream's grant passed its checks
   * before this runs, so its environment is the organization's and the control-plane client may remember that.
   */
  const servicesFor = (ctx: StreamContext): LiveServices => {
    const org = ctx.grant.org!;
    const key = (project: string) => { tenants.ensure(org, project); return tenantKey(org, project); };
    if (ctx.env) i4.learn(ctx.env, org);
    return {
      ...services,
      target: (envId) => targetOf(envId, org),
      ...redactedLive(executor, (p) => executor.secretValues(secretsKey(org, p))),
      syncPlan: (p) => services.syncPlan(key(p)),
      sourceKnown: (p, c) => services.sourceKnown(key(p), c),
      pushSource: (p, h, pack) => services.pushSource(key(p), h, pack),
      images: executor.imagesFor(org),
      secrets: async (p, call, value) => {
        if (!tenantSecrets) throw new Error("invalid: this executor has no store for its organizations' secrets");
        const out = await tenantSecrets.handle(org, p, call, value);
        // The project's settings follow at once, so its next job compiles with the change.
        if (call.op !== "list") tenants.setSecrets(org, p, await tenantSecrets.refs(org, p));
        return out;
      },
    };
  };
  // ACX-6: every I5 call this executor serves, to the stack's log group, its arguments redacted.
  const sink = o.aws?.audit ?? (stack?.logGroup ? new CloudWatchLogSink({ region, group: stack.logGroup, stream: `${o.executorId}/${hostname()}` }) : null);
  const audit = sink ? new ExecutorAudit({ sink, now: () => clock.now(), known: (ctx) => executor.secretValues(secretsKey(ctx.grant.org, ctx.project)), onError: (err) => log.warn("writing the audit failed", { err: String(err) }) }) : null;
  const retain = async () => { await bucketEvidence?.retain(profile.executor.evidenceDays).catch((err) => log.warn("setting the results' expiry failed", { err: String(err) })); };
  await retain();
  // A changed profile in the bucket: a profile that doesn't load leaves the last one in force (ACX-3).
  reloadNow = async () => {
    let next: OperatorConfig;
    try { next = load(); } catch (err) { log.warn("the changed operator profile doesn't load; keeping the last one", { err: String(err) }); return; }
    const days = profile.executor.evidenceDays;
    profile = next;
    vmBuilders.clear();
    Object.assign(limits, { maxActiveEnvs: next.limits.maxActiveEnvs, maxLocalEnvs: next.limits.local.maxEnvs });
    if (next.executor.evidenceDays !== days) await retain();
    log.info("the operator profile changed; reloaded");
  };
  const link = new ExecutorLink({
    brokerUrl: e.brokerUrl, tls: { cert: e.cert, key: e.key, ...(o.ca ? { ca: o.ca } : {}) }, onError: (err) => log.warn("relay link", { err: String(err) }),
    servePublic: (stream, name) => pixie.serve(stream, name),
    serve: (wire) => void acceptSession(wire, {
      executorId: o.executorId,
      key: e.relay, grantKey: e.grantKey, now: () => clock.now(),
      // An environment is looked for only among the grant's organization's, so another's isn't there.
      projectOf: async (envId, g) => (await targetOf(envId, g.org))?.project ?? null,
      handle: (s, ctx) => {
        void audit?.record(ctx);
        // Never the stream's bytes: the verb, the env and why it ended.
        s.once("error", (err) => log.warn("relay stream failed", { verb: ctx.verb, env: ctx.env, err: err.message }));
        serveStream(servicesFor(ctx), s, ctx);
      },
      onRefused: (reason) => log.warn("relay session refused", { reason }),
    }),
  });
  executor.start();
  await link.start();
  if (s3profile) await s3profile.start();
  update?.start();
  const prune = setInterval(() => void sources.prune().catch((err) => log.warn("pruning trees failed", { err })), 86_400_000);
  prune.unref();
  // Each organization's images past their days go, and blobs nothing has referenced across two runs (s3-registry.md).
  const expireImages = setInterval(() => void (async () => {
    if (!images) return;
    for (const tenant of await images.folders()) {
      const r = await images.expire(tenant, { imageDays: profile.registries.ecr.imageDays, cacheDays: CACHE_KEEP_DAYS, now: clock.now() });
      if (r.tags || r.revisions || r.blobs) log.info("expired images", { tenant, ...r });
    }
  })().catch((err) => log.warn("expiring images failed", { err })), SWEEP_GAP_MS);
  expireImages.unref();
  log.info("envd started in the executor role", { executorId: o.executorId, control: o.control, region, version: executorVersion(), ...(stack ? { bucket: stack.bucket } : {}) });
  return {
    executor, sources, buildRequests, enrolled: e, profile: () => profile, update,
    async stop() {
      clearInterval(prune);
      clearInterval(expireImages);
      s3profile?.stop();
      update?.stop();
      link.stop();
      await pixie.stop();
      await audit?.flush();
      await executor.stop();
      i4.close();
    },
  };
}

/** This build's version: the bundle's, else the release tarball's VERSION file, else the package's. */
export function executorVersion(): string {
  if (bundledVersion) return bundledVersion;
  for (const f of [new URL("../VERSION", import.meta.url), new URL("../package.json", import.meta.url)]) {
    try {
      const text = readFileSync(f, "utf8");
      return f.pathname.endsWith("VERSION") ? text.trim() : (JSON.parse(text) as { version: string }).version;
    } catch { /* the next */ }
  }
  return "0.0.0";
}

/** ReleaseUrl/<path>: through the instance role when it's an S3 URL (the VPC's S3 endpoint), else plain HTTPS. */
async function readRelease(url: string, region: string): Promise<string> {
  const s3 = /^https:\/\/([a-z0-9.-]+)\.s3[.-]([a-z0-9-]+\.)?amazonaws\.com\/(.+)$/.exec(url);
  if (s3) {
    const body = await new SdkS3({ bucket: s3[1]!, region: s3[2]?.replace(/\.$/, "") ?? region }).get(s3[3]!);
    if (!body) throw new Error(`${url} doesn't exist`);
    return body.toString("utf8");
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}

/** Starts the installer in its own unit, so it outlives this process, which it restarts. */
async function runInstaller(release: { url: string; identity: string }, version: string): Promise<void> {
  const { spawn } = await import("node:child_process");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("systemd-run", ["--unit", `pixie-executor-update-${Date.now()}`, "--collect", "/opt/pixie-executor/install-release.sh", release.url, version, release.identity],
      { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`systemd-run exited ${code}`))));
  });
}
