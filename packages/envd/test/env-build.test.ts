/**
 * Environments build through the image API (design §5.7, increment 11): the build step plans, resolves,
 * requests one build per absent image and waits; the overlay pins each built service by digest; Compose's
 * build fields translate onto the request; environments are waiters on their builds.
 */
import { describe, expect, it } from "vitest";
import { COMPOSE, harness, HARNESS_REGISTRY, jobKinds, SPEC, WT } from "./fakes.js";

const OVERLAY = "/compiled/compose.pixie.yaml";

async function up(h: ReturnType<typeof harness>, name?: string) {
  const st = await h.local.up("user:alice", { worktree: WT, ...(name ? { name } : {}) });
  await h.executor.drain();
  return await h.controller.status(st.id);
}

/** The overlay start wrote on the env's host. */
function overlay(h: ReturnType<typeof harness>): string {
  const path = [...h.runtime.fileContents.keys()].find((p) => p.endsWith(OVERLAY));
  return h.runtime.fileContents.get(path!)!;
}

/** The service block of the overlay, from its name to the next service. */
function block(text: string, svc: string): string {
  const m = new RegExp(`\\n  ${svc}:\\n((?:    .*\\n)+)`).exec(text);
  return m?.[1] ?? "";
}

const requests = (b: ReturnType<typeof harness>["imageBuilder"]) => b.builds.map((x) => x.request);

describe("the build step (design §5.7 The build step)", () => {
  it("sends one request per absent image on the local builder, waits, and pins each service to the loaded image (EBD-1, EBD-2, EBD-6)", async () => {
    const h = harness();
    const st = await up(h);
    expect(st.phase).toBe("ready");
    const treeId = h.store.getEnv(st.id)!.desired.source!.treeId;
    const reqs = requests(h.imageBuilder);
    expect(reqs.map((r) => ("load" in r.output ? r.output.load.ref : "")).sort()).toEqual([
      expect.stringMatching(/^pixie\/shop-api:[0-9a-f]{16}$/), expect.stringMatching(/^pixie\/shop-migrate:[0-9a-f]{16}$/), expect.stringMatching(/^pixie\/shop-web:[0-9a-f]{16}$/),
    ]);
    const api = reqs.find((r) => "load" in r.output && r.output.load.ref.startsWith("pixie/shop-api:"))!;
    // The context is the service's subtree of the env's own tree, packed from its worktree.
    expect(api).toMatchObject({ project: "shop", region: "local", context: { git: { tree: `${treeId}:api`, localRepo: WT } }, dockerfile: { path: "Dockerfile" }, network: "egress" });
    expect(reqs.find((r) => "load" in r.output && r.output.load.ref.startsWith("pixie/shop-migrate:"))!.target).toBe("migrate");
    // Every build's waiter is the env.
    expect(h.store.listBuilds().map((b) => b.waiters)).toEqual(Array(3).fill([`env:${st.id}`]));

    const text = overlay(h);
    for (const svc of ["api", "web", "migrate"]) {
      expect(block(text, svc)).toContain(`image: ${st.build!.services[svc]!.image}`);
      expect(block(text, svc)).toContain("pull_policy: never");
      expect(block(text, svc)).toContain("build: !reset null");
    }
    expect(st.build!.services.api).toEqual({ image: expect.stringMatching(/^pixie\/shop-api:/), reason: "missing", buildId: expect.stringMatching(/^bld_/) });
    // Nothing built on the env's host.
    expect(h.runtime.transportRuns.some((a) => a.join(" ").includes("compose") && a.includes("build"))).toBe(false);
  });

  it("on EC2, pushes to the registry through the region's builder VM and pins each service by digest with pull_policy missing (EBD-2, EBD-6)", async () => {
    const h = harness({ remote: true });
    const st = await up(h);
    expect(st.phase).toBe("ready");
    expect(h.imageBuilder.builds).toEqual([]);
    const reqs = requests(h.vmBuilder);
    expect(reqs.map((r) => r.region)).toEqual(["us-west-2", "us-west-2", "us-west-2"]);
    expect(reqs.map((r) => ("push" in r.output ? r.output.push.repo : "")).sort()).toEqual(["pixie/shop-api", "pixie/shop-migrate", "pixie/shop-web"]);
    const text = overlay(h);
    for (const svc of ["api", "web", "migrate"]) {
      const b = block(text, svc);
      // Pinned to the manifest's digest the build recorded, which differs from the image config's.
      const rec = h.store.getBuild(st.build!.services[svc]!.buildId!)!;
      expect(rec.manifest_digest).not.toBe(rec.config_digest);
      expect(b).toContain(`image: ${HARNESS_REGISTRY}/pixie/shop-${svc}@${rec.manifest_digest}\n`);
      expect(b).toContain("pull_policy: missing");
      expect(b).toContain("build: !reset null");
    }
    // Nothing built on the VM: no docker compose build ran over its transport.
    expect(h.runtime.transportRuns.filter((a) => a[0] === "docker" && a.includes("compose") && a.includes("build"))).toEqual([]);
  });

  it("builds nothing when every tag is present, and reports each service as present (EBD-1, MCP-2)", async () => {
    const h = harness();
    const st = await up(h);
    h.git.write(WT, "README.md", "unrelated");
    h.imageBuilder.builds.length = 0;
    const again = await up(h);
    expect([again.phase, again.generation]).toEqual(["ready", 2]);
    expect(h.imageBuilder.builds).toEqual([]);
    expect(Object.values(again.build!.services).map((s) => s.reason)).toEqual(["present", "present", "present"]);
    // env_status over the API carries the same per-service result.
    const status = (await h.api.handle(h.admin, "env.status", { env: st.id })) as typeof again;
    expect(status.build).toEqual(again.build);
  });

  it("heartbeats the build step's lease while it waits on a build (EBD-1)", { timeout: 20_000 }, async () => {
    // The executor's own heartbeat timer never fires in this test: only the build step's waits can renew its lease.
    const h = harness({ heartbeatMs: 3_600_000 });
    h.imageBuilder.holdAll = true;
    const st = await h.local.up("user:alice", { worktree: WT });
    const step = () => h.store.db.prepare("SELECT id, state, lease_expires_at FROM jobs WHERE env_id = ? AND kind = 'build'").get(st.id) as { id: string; state: string; lease_expires_at: number } | undefined;
    h.executor.start();
    try {
      await until(() => step()?.state === "running" && h.store.listBuilds().length === 3);
      const claimed = step()!.lease_expires_at;
      const leaseMs = claimed - h.clock.now();
      // Round after round, more than a lease's time passes while every build is held, and each wait on a build
      // ends its slice: the step renews its lease before it waits again, so the lease never stays expired.
      for (let round = 0; round < 5; round++) {
        h.clock.advance(leaseMs + 1_000);
        expect(step()!.lease_expires_at).toBeLessThan(h.clock.now());
        await until(() => step()!.lease_expires_at > h.clock.now(), () => {
          for (const b of h.store.listBuilds()) h.images.emit("build", b.id);
        });
      }
      const s = step()!;
      expect(s.state).toBe("running");
      expect(s.lease_expires_at).toBeGreaterThan(claimed + 5 * leaseMs);
      expect(h.store.listBuilds().every((b) => b.state !== "done")).toBe(true);
      h.imageBuilder.holdAll = false;
      for (const b of h.imageBuilder.builds) h.imageBuilder.release(b.buildId);
      await until(async () => (await h.controller.status(st.id)).phase === "ready", () => h.clock.advance(1_000), 10_000);
      expect(jobKinds(h.store, st.id)).toEqual(["provision", "sync", "build", "start", "seed"]);
    } finally {
      h.imageBuilder.holdAll = false;
      for (const b of h.imageBuilder.builds) h.imageBuilder.release(b.buildId);
      await h.executor.stop();
    }
  });

  it("fails the build step with the first outcome that isn't built, naming the service (EBD-1)", async () => {
    const h = harness();
    h.imageBuilder.next = (p) => ("load" in p.request.output && p.request.output.load.ref.startsWith("pixie/shop-api:")
      ? { outcome: "failed", reason: "step_failed", detail: "RUN npm ci exited 1" } : {});
    const st = await up(h);
    expect([st.phase, st.failedStep, st.lastError?.code, st.lastError?.retryable]).toEqual(["failed", "build", "build_failed", false]);
    expect(st.lastError!.message).toMatch(/the build of api \(bld_\w+\) ended failed\/step_failed: RUN npm ci exited 1/);
    expect(jobKinds(h.store, st.id)).toEqual(["provision", "sync", "build:failed"]);
  });

  it("names environments' images under registries.ecr.env_prefix (RET-3)", async () => {
    const h = harness({ remote: true, envImagePrefix: "rbb/" });
    const st = await up(h);
    expect(st.phase).toBe("ready");
    expect(requests(h.vmBuilder).map((r) => ("push" in r.output ? r.output.push.repo : "")).sort()).toEqual(["rbb/shop-api", "rbb/shop-migrate", "rbb/shop-web"]);
    const images = h.compiled(st.id).images;
    const text = overlay(h);
    for (const svc of ["api", "web", "migrate"]) {
      // The ref is <env_prefix><project>-<service>:<digest>, and the build pushes that tag.
      expect(images[svc]).toMatch(new RegExp(`^rbb/shop-${svc}:[0-9a-f]{16}$`));
      const push = requests(h.vmBuilder).map((r) => ("push" in r.output ? r.output.push : null)).find((x) => x?.repo === `rbb/shop-${svc}`)!;
      expect(`${push.repo}:${push.tag}`).toBe(images[svc]);
      // The overlay on the env's host pins <registry>/<env_prefix><project>-<service>@<manifestDigest>.
      const rec = h.store.getBuild(st.build!.services[svc]!.buildId!)!;
      expect(block(text, svc)).toContain(`image: ${HARNESS_REGISTRY}/rbb/shop-${svc}@${rec.manifest_digest}\n`);
      expect(st.build!.services[svc]!.image).toBe(`${HARNESS_REGISTRY}/rbb/shop-${svc}@${rec.manifest_digest}`);
    }
    expect(text).not.toContain(`${HARNESS_REGISTRY}/pixie/`);
  });

  it("env_rebuild force-builds the named service and returns its new digest (EBD-7)", async () => {
    const h = harness();
    const st = await up(h);
    const before = st.build!.services;
    h.imageBuilder.builds.length = 0;
    const call = h.api.handle(h.admin, "env.rebuild", { env: st.id, services: ["api"] }) as Promise<typeof st>;
    await new Promise((r) => setTimeout(r, 10));
    await h.executor.drain();
    const after = await call;
    expect([after.phase, after.generation, after.servedGeneration]).toEqual(["ready", 2, 2]);
    expect(requests(h.imageBuilder).map((r) => [("load" in r.output && r.output.load.ref.split(":")[0]), r.force])).toEqual([["pixie/shop-api", true]]);
    expect(after.build!.services.api!.reason).toBe("forced");
    expect(after.build!.services.api!.buildId).not.toBe(before.api!.buildId);
    expect(after.build!.services.web).toEqual({ ...before.web, reason: "present", buildId: undefined } as never);
    // A new generation that builds, then starts and seeds as any other does.
    expect(jobKinds(h.store, st.id)).toEqual(["provision", "sync", "build", "start", "seed", "sync", "build", "start", "seed"]);
  });

  it("env_rebuild on EC2 returns the forced build's new digest, which the env then runs, and seeds after the start (EBD-7)", async () => {
    const h = harness({ remote: true });
    const st = await up(h);
    const before = st.build!.services;
    h.vmBuilder.builds.length = 0;
    const call = h.api.handle(h.admin, "env.rebuild", { env: st.id, services: ["api"] }) as Promise<typeof st>;
    await new Promise((r) => setTimeout(r, 10));
    await h.executor.drain();
    const after = await call;
    expect([after.phase, after.generation, after.servedGeneration]).toEqual(["ready", 2, 2]);
    expect(requests(h.vmBuilder).map((r) => [("push" in r.output && r.output.push.repo), r.force])).toEqual([["pixie/shop-api", true]]);
    expect(jobKinds(h.store, st.id)).toEqual(["provision", "sync", "build", "start", "seed", "sync", "build", "start", "seed"]);
    // The returned image is the forced build's own manifest digest, not the one it replaced.
    const rec = h.store.getBuild(after.build!.services.api!.buildId!)!;
    expect(after.build!.services.api).toEqual({ image: `${HARNESS_REGISTRY}/pixie/shop-api@${rec.manifest_digest}`, reason: "forced", buildId: rec.id });
    expect(after.build!.services.api!.image).not.toBe(before.api!.image);
    expect(after.build!.services.api!.image.split("@")[1]).not.toBe(before.api!.image.split("@")[1]);
    // The start after it pinned the new digest on the VM; the services it didn't name keep theirs.
    expect(block(overlay(h), "api")).toContain(`image: ${after.build!.services.api!.image}\n`);
    expect(after.build!.services.web!.image).toBe(before.web!.image);
  });
});

describe("job slots and image builds (design §5.7, §8.5)", () => {
  it("runs image builds while env build steps waiting on them hold every job slot", { timeout: 20_000 }, async () => {
    const h = harness({ limits: { maxLocalEnvs: 8 }, images: { maxParallelBuilds: 8 }, maxParallel: 3 });
    const envs = await Promise.all(["a", "b", "c", "d"].map((name) => h.local.up("user:alice", { worktree: WT, name })));
    h.executor.start();
    try {
      await until(async () => (await Promise.all(envs.map((e) => h.controller.status(e.id)))).every((s) => s.phase === "ready"), () => h.clock.advance(1_000), 15_000).catch(async (e) => {
        throw new Error(`${e}: ${JSON.stringify((await Promise.all(envs.map((x) => h.controller.status(x.id)))).map((s) => [s.phase, s.waiting, s.lastError?.message]))}`);
      });
    } finally {
      await h.executor.stop();
    }
  });
});

describe("an image gone from the registry (design §5.7 Retention)", () => {
  const GONE = { exitCode: 1, logTail: ["api Error manifest unknown: OCI index found, but manifest unknown", "Error response from daemon: manifest unknown"] };

  it("sends the build step back to resolve when a pull finds its image gone, which builds it again (RET-2)", async () => {
    const h = harness({ remote: true });
    const st = await up(h);
    const builds = h.vmBuilder.builds.length;
    // ECR expired every image after this env's next resolve found them: the start's pulls find them gone.
    h.git.write(WT, "README.md", "a new tree, the same images");
    h.runtime.nextBoots.push(GONE);
    const t = await h.local.up("user:alice", { worktree: WT });
    await h.executor.runOnce(); // sync
    await h.executor.runOnce(); // build: every image present
    expect(h.vmBuilder.builds.length).toBe(builds);
    h.vmBuilder.present.clear();
    await h.executor.drain();
    const after = await h.controller.status(t.id);
    expect([after.phase, after.servedGeneration]).toEqual(["ready", 2]);
    expect(jobKinds(h.store, st.id).slice(5)).toEqual(["sync", "build", "start:failed", "build", "start", "seed"]);
    // Resolve took only the registry's word: each image was built again, and the env runs the new digests.
    expect(h.vmBuilder.builds.length).toBe(builds + 3);
    expect(Object.values(after.build!.services).every((s) => s.reason !== "present")).toBe(true);
  });

  it("fails the start, naming the image, when the pull finds it gone again after the rebuild (RET-2)", async () => {
    const h = harness({ remote: true });
    await up(h);
    h.git.write(WT, "README.md", "a new tree, the same images");
    h.runtime.nextBoots.push(GONE, GONE);
    const t = await h.local.up("user:alice", { worktree: WT });
    await h.executor.drain();
    const after = await h.controller.status(t.id);
    expect([after.phase, after.failedStep, after.lastError?.code]).toEqual(["failed", "start", "image_gone"]);
    expect(after.lastError!.message).toMatch(/^a pinned image is gone from the registry(: \S+)?$/);
    expect(after.lastError!.message).not.toMatch(/manifest unknown/);
    expect(jobKinds(h.store, t.id).slice(5)).toEqual(["sync", "build", "start:failed", "build", "start:failed"]);
  });

  it("treats a boot failure that isn't a missing image as the boot's own (RET-2)", async () => {
    const h = harness({ remote: true });
    h.runtime.nextBoots.push({ exitCode: 1, logTail: ["service api failed to start"] });
    const st = await up(h);
    expect([st.phase, st.failedStep, st.lastError?.code]).toEqual(["failed", "start", "boot_failed"]);
  });
});

describe("an image the hosted registry lost (GH-108)", () => {
  /** A hosted harness whose hosts can pull only what the registry still holds. */
  function hosted() {
    const h = harness({ remote: true, hostedImages: true });
    // A tag's newest record is the one whose build ended last, so builds end when they do, not at the fake's fixed time.
    h.vmBuilder.next = () => ({ endedAt: h.clock.now() });
    const boot = h.runtime.awaitBoot.bind(h.runtime);
    h.runtime.awaitBoot = async (host, ...rest) => {
      const envId = (host as { id?: string }).id!.replace(/^host-/, "");
      const pinned = [...h.runtime.fileContents].filter(([p]) => p.includes(envId) && p.endsWith(OVERLAY)).flatMap(([, text]) => [...text.matchAll(/pixie\/shop-\w+@(sha256:[0-9a-f]{64})/g)].map((m) => m[1]!));
      if (pinned.some((d) => !h.vmBuilder.present.has(d))) h.runtime.nextBoots.push({ exitCode: 1, logTail: ["Error response from daemon: manifest unknown"] });
      return boot(host, ...rest);
    };
    return h;
  }

  it("builds each lost image once, and the environment starts, though the build records call them present", async () => {
    const h = hosted();
    expect((await up(h)).phase).toBe("ready");
    const builds = h.vmBuilder.builds.length;
    h.vmBuilder.present.clear();
    h.git.write(WT, "README.md", "a new tree, the same images");
    const after = await up(h);
    expect([after.phase, after.servedGeneration, after.lastError?.message]).toEqual(["ready", 2, undefined]);
    expect(h.vmBuilder.builds.length).toBe(builds + 3);
    expect(jobKinds(h.store, after.id).slice(5)).toEqual(["sync", "build", "start", "seed"]);
    // The new builds are the tags' newest records, so the next up builds nothing.
    h.git.write(WT, "README.md", "another tree, the same images");
    expect((await up(h)).phase).toBe("ready");
    expect(h.vmBuilder.builds.length).toBe(builds + 3);
  });

  it("builds only what the registry lost", async () => {
    const h = hosted();
    const st = await up(h);
    const builds = h.vmBuilder.builds.length;
    h.vmBuilder.present.delete(/sha256:[0-9a-f]{64}/.exec(st.build!.services.web!.image)![0]);
    h.git.write(WT, "README.md", "a new tree, the same images");
    const after = await up(h);
    expect(after.phase).toBe("ready");
    expect(h.vmBuilder.builds.slice(builds).map((b) => ("push" in b.request.output ? b.request.output.push.repo : ""))).toEqual(["pixie/shop-web"]);
    expect(Object.fromEntries(Object.entries(after.build!.services).map(([k, s]) => [k, s.reason]))).toEqual({ api: "present", migrate: "present", web: "missing" });
  });

  it("builds a lost image once for two environments that come up together", async () => {
    const h = hosted();
    await up(h);
    h.vmBuilder.present.clear();
    h.vmBuilder.holdAll = true;
    const before = h.vmBuilder.builds.length;
    const envs = await Promise.all(["one", "two"].map((name) => h.local.up("user:alice", { worktree: WT, name })));
    const waitedByBoth = () => h.store.listBuilds().filter((b) => b.state !== "done" && b.waiters.length === 2).map((b) => b.repo).sort();
    const release = () => {
      h.vmBuilder.holdAll = false;
      for (const b of h.vmBuilder.builds) h.vmBuilder.release(b.buildId);
    };
    h.executor.start();
    try {
      // web's args carry each env's URLs, so each env has its own; api and migrate are one image for both.
      await until(() => waitedByBoth().length === 2);
      expect(waitedByBoth()).toEqual(["pixie/shop-api", "pixie/shop-migrate"]);
      await until(async () => (await Promise.all(envs.map((e) => h.controller.status(e.id)))).every((s) => s.phase === "ready"), () => { release(); h.clock.advance(1_000); });
      expect(h.vmBuilder.builds.slice(before).map((b) => ("push" in b.request.output ? b.request.output.push.repo : "")).sort())
        .toEqual(["pixie/shop-api", "pixie/shop-migrate", "pixie/shop-web", "pixie/shop-web"]);
    } finally {
      release();
      await h.executor.stop();
    }
  });
});

describe("Compose build fields (design §5.7 Compose translation)", () => {
  const withCompose = (compose: string, project = {}) => {
    const h = harness({ project });
    h.git.write(WT, "compose.yaml", compose);
    return h;
  };

  it("maps additional_contexts, secrets, ssh, extra_hosts, network and a Dockerfile outside the context onto the request (EBD-3)", async () => {
    const h = withCompose(`services:
  web: { build: { context: web, dockerfile: ../docker/web.Dockerfile, network: none, extra_hosts: ["proxy:10.0.0.5"], additional_contexts: { shared: ./shared } } }
  api: { build: { context: api, secrets: [STRIPE_KEY], ssh: [default] } }
  migrate: { build: { context: api, target: migrate } }
  postgres: { image: postgres:16 }
`, { buildSshKey: "file:/keys/deploy" });
    const st = await up(h);
    expect(st.phase).toBe("ready");
    const treeId = h.store.getEnv(st.id)!.desired.source!.treeId;
    const of = (svc: string) => requests(h.imageBuilder).find((r) => "load" in r.output && r.output.load.ref.startsWith(`pixie/shop-${svc}:`))!;
    expect(of("web")).toMatchObject({
      network: "none", extraHosts: { proxy: "10.0.0.5" },
      namedContexts: { shared: { git: { tree: `${treeId}:shared`, localRepo: WT } }, "pixie-dockerfile": { git: { tree: `${treeId}:docker`, localRepo: WT } } },
      dockerfile: { context: "pixie-dockerfile", path: "web.Dockerfile" },
    });
    expect(of("api")).toMatchObject({ secrets: [{ id: "STRIPE_KEY", ref: "STRIPE_KEY" }], ssh: [{ id: "default", keyRef: "build_ssh_key" }] });
    // The image API served the deploy key from the operator profile, not the developer's agent.
    expect(h.imageBuilder.builds.find((b) => b.request === of("api"))!.sshKeys).toEqual({ default: "file:/keys/deploy" });
  });

  it.each([
    ["build.network: host", "  web: { build: { context: web, network: host } }", /^service web: build\.network: host is refused/],
    ["a build secret the profile doesn't hold", "  web: { build: { context: web, secrets: [NPM_TOKEN] } }", /^service web: build secret NPM_TOKEN isn't one projects\.shop\.secrets holds/],
    ["build.ssh without build_ssh_key", "  web: { build: { context: web, ssh: [default] } }", /^service web: build\.ssh needs projects\.shop\.build_ssh_key/],
    ["a named context that isn't a path", "  web: { build: { context: web, additional_contexts: { base: \"docker-image://alpine:3.20\" } } }", /^service web: additional_contexts\.base is docker-image:\/\/alpine:3\.20/],
  ])("refuses %s at plan, naming the service, before any build (EBD-3)", async (_, web, message) => {
    const h = withCompose(`services:\n${web}\n  api: { build: { context: api } }\n  migrate: { build: { context: api, target: migrate } }\n  postgres: { image: postgres:16 }\n`);
    const st = await up(h);
    expect([st.phase, st.failedStep, st.lastError?.code, st.lastError?.retryable]).toEqual(["failed", "build", "policy", false]);
    expect(st.lastError!.message).toMatch(message);
    expect(st.needsHuman).toBeTruthy();
    expect(h.imageBuilder.builds).toEqual([]);
  });

  it("the spec and compose fixtures still build their three images", () => {
    expect(SPEC).toContain("migrate: { paths: [\"api/**\"] }");
    expect(COMPOSE).toContain("migrate: { build: { context: api, target: migrate } }");
  });
});

describe("environments are waiters (design §5.7)", () => {
  // The executor's own loop, so both envs' build steps run at once, as they do in envd.
  // Admission retries a held build after 10 s of the fake clock, so the nudge moves it on.
  const releaseAll = (h: ReturnType<typeof harness>) => () => {
    h.imageBuilder.holdAll = false;
    for (const x of h.imageBuilder.builds) h.imageBuilder.release(x.buildId);
    h.clock.advance(11_000);
  };

  it("two environments needing one image join one build; env_down of one leaves it for the other (EBD-4)", async () => {
    const h = harness({ limits: { maxLocalEnvs: 4 }, images: { maxParallelBuilds: 3 }, maxParallel: 8 });
    h.imageBuilder.holdAll = true;
    const a = await h.local.up("user:alice", { worktree: WT, name: "one" });
    const b = await h.local.up("user:alice", { worktree: WT, name: "two" });
    const byKey = () => Object.fromEntries(h.store.listBuilds().map((x) => [x.key.replace(/:.*/, ""), x]));
    h.executor.start();
    try {
      await until(() => h.store.listBuilds().length === 4 && h.store.listBuilds().filter((x) => x.waiters.length === 2).length === 2);
      // api and migrate are one build each with both envs waiting; web's args carry each env's URLs, so each env has its own.
      const both = [`env:${a.id}`, `env:${b.id}`].sort();
      expect([...byKey()["pixie/shop-api"]!.waiters].sort()).toEqual(both);
      expect([...byKey()["pixie/shop-migrate"]!.waiters].sort()).toEqual(both);
      expect(h.store.listBuilds().filter((x) => x.key.startsWith("pixie/shop-web:")).map((x) => x.waiters)).toEqual([[`env:${a.id}`], [`env:${b.id}`]]);
      const aWeb = h.store.listBuilds().find((x) => x.key.startsWith("pixie/shop-web:") && x.waiters[0] === `env:${a.id}`)!.id;
      await h.controller.down(a.id);
      await until(async () => (await h.controller.status(a.id)).phase === "destroyed");
      // The shared builds go on for the env still waiting; the one only the destroyed env waited on is cancelled.
      expect([byKey()["pixie/shop-api"], byKey()["pixie/shop-migrate"]].map((x) => [x!.state === "done" ? x!.outcome : "live", x!.waiters])).toEqual(Array(2).fill(["live", [`env:${b.id}`]]));
      expect(h.store.getBuild(aWeb)).toMatchObject({ state: "done", outcome: "cancelled", reason: "env_down" });
      // Each nudge moves the fake clock, so the env still waiting is touched too, as an agent waiting on it would.
      await until(async () => (await h.controller.status(b.id)).phase === "ready", () => { releaseAll(h)(); void h.controller.touch(b.id); });
      expect([byKey()["pixie/shop-api"]!.outcome, byKey()["pixie/shop-migrate"]!.outcome]).toEqual(["built", "built"]);
    } finally {
      // Whatever the outcome, nothing may stay held: cancel the envs' steps and let every build end.
      for (const e of await h.controller.list()) if (e.phase !== "destroyed") await h.controller.down(e.id);
      releaseAll(h)();
      await h.executor.stop();
    }
  });

  it("joins a live build of the same tag from a tree that differs outside the service's inputs (EBD-4)", async () => {
    const h = harness({ limits: { maxLocalEnvs: 4 }, images: { maxParallelBuilds: 3 }, maxParallel: 8 });
    h.imageBuilder.holdAll = true;
    const a = await h.local.up("user:alice", { worktree: WT, name: "one" });
    h.executor.start();
    try {
      await until(() => h.store.listBuilds().length === 3);
      h.git.write(WT, "README.md", "changed, outside every service's paths");
      const b = await h.local.up("user:alice", { worktree: WT, name: "two" });
      expect(h.store.getEnv(b.id)!.desired.source!.treeId).not.toBe(h.store.getEnv(a.id)!.desired.source!.treeId);
      // api's context is cut from another tree, so its request hash differs, but its tag is the same: b joins a's build.
      await until(() => h.store.listBuilds().filter((x) => x.waiters.length === 2).length === 2);
      const api = h.store.listBuilds().filter((x) => x.key.startsWith("pixie/shop-api:"));
      expect(api).toHaveLength(1);
      expect(api[0]!.waiters).toEqual([`env:${a.id}`, `env:${b.id}`]);
      await until(async () => (await Promise.all([a, b].map((e) => h.controller.status(e.id)))).every((s) => s.phase === "ready"), releaseAll(h));
    } finally {
      // Whatever the outcome, nothing may stay held: cancel the envs' steps and let every build end.
      for (const e of await h.controller.list()) if (e.phase !== "destroyed") await h.controller.down(e.id);
      releaseAll(h)();
      await h.executor.stop();
    }
  });
});

/** Polls until the condition holds, nudging between polls; fails after `ms`. */
async function until(cond: () => boolean | Promise<boolean>, nudge?: () => void, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`condition never held: ${cond.toString()}`);
    nudge?.();
    await new Promise((r) => setTimeout(r, 10));
  }
}
