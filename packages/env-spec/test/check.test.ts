import { describe, expect, it } from "vitest";
import { check, checkRendered, DEFAULT_SYNC_EXCLUDE, hasErrors, loadSpec, normalize } from "../src/index.js";
import { fixtureFiles, memFs, ROOT } from "./helpers.js";

async function spec(xenv: string, services: string, links: Record<string, string> = {}) {
  const text = `x-env:\n${xenv.replace(/^/gm, "  ")}\nservices:\n${services.replace(/^/gm, "  ")}\n`;
  return loadSpec({ repoRoot: ROOT }, memFs({ [`${ROOT}/compose.env.yaml`]: text }, links));
}
const rules = (fs: { rule: string }[]) => fs.map((f) => f.rule);

describe("normalize: defaults", () => {
  it("fills every default from spec-reference.md", () => {
    const { xenv, findings } = normalize({ version: 1, project: "p", expose: { web: { service: "web", port: 3000 } } });
    expect(findings).toEqual([]);
    expect(xenv.runtime.default).toBe("local-compose");
    expect(xenv.sync.exclude).toEqual(DEFAULT_SYNC_EXCLUDE);
    expect(xenv.expose.web).toEqual({ service: "web", port: 3000, kind: "http", websocket: false, mode: "subdomain", public: false });
    expect(xenv.ready).toEqual({ completed: [], healthy: ["web"], probes: [], timeoutMs: 45 * 60_000 });
    expect(xenv.lifecycle).toEqual({ idleTtlMs: 15 * 60_000, maxTtlMs: 72 * 3_600_000, onIdle: "sleep", onMax: "destroy", wakeOnRequest: false });
  });

  it("defaults scenario retries to 1 and db_diff max_rows to 1000", () => {
    const { xenv } = normalize({
      version: 1, project: "p",
      verify: { db_diff: { service: "pg", database: "app", tables: ["t"] }, scenarios: { s: { runner: "command", service: "a", argv: ["true"] } } },
    });
    expect(xenv.verify.scenarios.s!.retries).toBe(1);
    expect(xenv.verify.dbDiff!.maxRows).toBe(1000);
  });
});

describe("normalize: schema errors", () => {
  it.each([
    [{ version: 2, project: "p" }, "schema.version"],
    [{ version: 1, project: "Bad_Name" }, "schema.project"],
    [{ version: 1, project: "p", runtime: { default: "k8s" } }, "schema.enum"],
    [{ version: 1, project: "p", expose: { "this-route-name-is-too-long": { service: "a", port: 1 } } }, "schema.route_name"],
    [{ version: 1, project: "p", expose: { web: { service: "a", port: 70000 } } }, "schema.type"],
    [{ version: 1, project: "p", ready: { timeout: "soon" } }, "schema.duration"],
    [{ version: 1, project: "p", hooks: { after_up: ["no colon here"] } }, "schema.command"],
    [{ version: 1, project: "p", data: { pg: { provider: "pg-template" } } }, "schema.required"],
    [{ version: 1, project: "p", secrets: { "bad-name": { target: "a" } } }, "schema.secret_name"],
    [{ version: 1, project: "p", verify: { scenarios: { s: { runner: "playwright" } } } }, "schema.required"],
  ])("%j → %s", (raw, rule) => {
    expect(rules(normalize(raw).findings)).toContain(rule);
  });
});

describe("normalize: unknown fields (design §5.3)", () => {
  it("reports each field no reader knows as an error naming its path, at any depth, and accepts dictionary keys", () => {
    const { findings } = normalize({
      version: 1, project: "p", overlay_dir: "/etc",
      expose: { web: { service: "web", port: 3000, prot: "http" }, api: { service: "api", port: 8080 } },
      lifecycle: { idle_ttl: "1h", idle_tll: "2h" },
    });
    expect(findings.filter((f) => f.rule === "schema.unknown_field").map((f) => [f.level, f.path, f.message])).toEqual([
      ["error", "x-env.overlay_dir", "unknown field overlay_dir"],
      ["error", "x-env.expose.web.prot", "unknown field prot"],
      ["error", "x-env.lifecycle.idle_tll", "unknown field idle_tll"],
    ]);
  });

  it("names the spec file beside the field when the spec loads (SEAM-7)", async () => {
    const s = await spec("version: 1\nproject: p\nexpose: { web: { service: web, port: 3000, prot: http } }", "web: { image: nginx }");
    const f = check(s, { allow: [] }).find((x) => x.rule === "schema.unknown_field")!;
    expect([s.specPath, f.path]).toEqual([`${ROOT}/compose.env.yaml`, "x-env.expose.web.prot"]);
    expect(hasErrors([f])).toBe(true);
  });
});

describe("check: references", () => {
  it("passes the generic fixture with no errors", async () => {
    const s = await loadSpec({ repoRoot: ROOT }, memFs(fixtureFiles("generic")));
    expect(check(s, { allow: [] }).filter((f) => f.level === "error")).toEqual([]);
  });

  it("passes the large fixture with no finding at all, and nothing allowed", async () => {
    const s = await loadSpec({ repoRoot: ROOT }, memFs(fixtureFiles("large")));
    expect(check(s, { allow: [] })).toEqual([]);
  });

  it.each([
    ["expose: { web: { service: nope, port: 1 } }", "ref.service"],
    ["ready: { probes: [{ route: missing, path: /, expect: 200 }] }", "ref.route"],
    ["expose: { db: { service: a, port: 5432, kind: tcp } }\nready: { probes: [{ route: db, path: /, expect: 200 }] }", "ref.route"],
    ["build: { a: { paths: [x/**] } }", "ref.build"],
  ])("%s → %s", async (xenv, rule) => {
    const s = await spec(`version: 1\nproject: p\n${xenv}`, "a: { image: x }");
    expect(rules(check(s, { allow: [] }))).toContain(rule);
  });

  it("warns when share_with joins services with different build targets", async () => {
    const s = await spec("version: 1\nproject: p\nbuild: { b: { share_with: a } }", "a: { build: { context: . } }\nb: { build: { context: ., target: t } }");
    expect(check(s, { allow: [] }).find((f) => f.rule === "build.share_with_mismatch")?.level).toBe("warning");
  });

  it("rejects a secret used as a build arg, by key or by reference (T8)", async () => {
    const s = await spec(
      "version: 1\nproject: p\nsecrets: { NPM_TOKEN: { target: a }, API_KEY: { target: a } }",
      "a: { build: { context: ., args: { NPM_TOKEN: x, OTHER: \"${API_KEY}\" } } }",
    );
    const found = check(s, { allow: [] }).filter((f) => f.rule === "secret.build_arg");
    expect(found.map((f) => [f.level, f.path])).toEqual([
      ["error", "services.a.build.args.NPM_TOKEN"],
      ["error", "services.a.build.args.OTHER"],
    ]);
  });
});

describe("check: policy lint (design §14.3)", () => {
  it.each([
    ["privileged: true", "policy.privileged", "privileged"],
    ["network_mode: host", "policy.host_namespace", "host_namespaces"],
    ["pid: host", "policy.host_namespace", "host_namespaces"],
    ["ipc: host", "policy.host_namespace", "host_namespaces"],
    ["devices: [/dev/kvm]", "policy.devices", "devices"],
    ["cap_add: [SYS_ADMIN]", "policy.cap_add", "cap_add"],
    ["volumes: [/var/run/docker.sock:/var/run/docker.sock]", "policy.docker_sock", "docker_sock"],
    ["volumes: [/etc:/host-etc:ro]", "policy.mount_outside", "outside_mounts"],
    ["volumes: [../sibling:/x]", "policy.mount_outside", "outside_mounts"],
    ["volumes: [~/.aws:/root/.aws]", "policy.mount_outside", "outside_mounts"],
    ["volumes: [{ type: bind, source: /home, target: /h }]", "policy.mount_outside", "outside_mounts"],
    ["env_file: [/etc/secrets.env]", "policy.env_file_outside", "outside_mounts"],
    ["build: { context: ../elsewhere }", "policy.context_outside", "outside_mounts"],
  ] as const)("%s → %s: an error on every runtime naming projects.p.allow, and allowed by allow: [%s]", async (svc, rule, feature) => {
    const s = await spec("version: 1\nproject: p", `a:\n  image: x\n  ${svc}`);
    const found = check(s, { allow: [] }).find((f) => f.rule === rule);
    expect(found?.level).toBe("error");
    expect(found?.message).toContain(`projects.p.allow: [${feature}]`);
    expect(check(s, { allow: [feature] }).find((f) => f.rule === rule)).toBeUndefined();
    // Allowing a different feature leaves this one refused.
    const other = feature === "privileged" ? "devices" : "privileged";
    expect(check(s, { allow: [other] }).find((f) => f.rule === rule)?.level).toBe("error");
  });

  it("refuses privileged: true until the project allows it, and the error names projects.<p>.allow", async () => {
    const s = await spec("version: 1\nproject: shop", "a:\n  image: x\n  privileged: true");
    expect(hasErrors(check(s, { allow: [] }))).toBe(true);
    expect(check(s, { allow: [] }).find((f) => f.rule === "policy.privileged")?.message).toMatch(/projects\.shop\.allow/);
    expect(hasErrors(check(s, { allow: ["privileged"] }))).toBe(false);
  });

  it("refuses top-level secret files outside the worktree until outside_mounts is allowed", async () => {
    const text = "x-env: { version: 1, project: p }\nservices: { a: { image: x } }\nsecrets: { s: { file: /etc/shadow } }\n";
    const s = await loadSpec({ repoRoot: ROOT }, memFs({ [`${ROOT}/compose.env.yaml`]: text }));
    expect(check(s, { allow: [] }).find((f) => f.rule === "policy.file_outside")?.level).toBe("error");
    expect(rules(check(s, { allow: ["outside_mounts"] }))).not.toContain("policy.file_outside");
  });

  it.each([
    "cap_add: [NET_BIND_SERVICE, CAP_CHOWN]",
    "volumes: [./src:/app/src, data:/data]",
    "env_file: .env",
    "network_mode: service:b",
  ])("allows %s", async (svc) => {
    const s = await spec("version: 1\nproject: p", `a:\n  image: x\n  ${svc}\nb: { image: y }`);
    expect(hasErrors(check(s, { allow: [] }))).toBe(false);
  });

  it("follows symlinks: an in-repo path that links outside the worktree is rejected", async () => {
    const s = await spec("version: 1\nproject: p", "a:\n  image: x\n  volumes: [./cache:/cache]", { [`${ROOT}/cache`]: "/var/lib/shared" });
    expect(rules(check(s, { allow: [] }))).toContain("policy.mount_outside");
  });

  it("ignores services outside the active profiles", async () => {
    const s = await spec("version: 1\nproject: p\ncompose: { profiles: [app] }", "a:\n  image: x\n  privileged: true\n  profiles: [tools]");
    expect(hasErrors(check(s, { allow: [] }))).toBe(false);
  });

});

describe("check: the policy lint sees what Compose will run (design §14.3)", () => {
  async function top(extra: string, svc = "a: { image: x }") {
    const text = `x-env: { version: 1, project: p }\nservices:\n  ${svc}\n${extra}`;
    return loadSpec({ repoRoot: ROOT }, memFs({ [`${ROOT}/compose.env.yaml`]: text }));
  }

  it.each([
    ['privileged: "${X:-true}"'],
    ['network_mode: "${X:-host}"'],
    ['pid: "${X:-host}"'],
    ['volumes: ["${X:-/}:/host"]'],
    ['volumes: ["${HOME}/.ssh:/k"]'],
    ['volumes: [{ type: bind, source: "${X:-/}", target: /h }]'],
    ['volumes: [{ type: "${T:-bind}", source: /, target: /h }]'],
    ['env_file: ["${X:-/etc}/x.env"]'],
    ['build: { context: "${X:-..}" }'],
    ['security_opt: ["${X:-seccomp=unconfined}"]'],
    ['cap_add: ["${X:-SYS_ADMIN}"]'],
  ])("refuses %s: a field that decides the boundary must be literal, whatever the project allows", async (svc) => {
    const s = await spec("version: 1\nproject: p", `a:\n  image: x\n  ${svc}`);
    const all = ["privileged", "host_namespaces", "docker_sock", "devices", "cap_add", "outside_mounts"] as const;
    const found = check(s, { allow: all }).find((f) => f.rule === "policy.interpolated");
    expect(found?.level).toBe("error");
  });

  it.each([
    ["security_opt: [seccomp=unconfined]", "policy.privileged", "privileged"],
    ["security_opt: [\"apparmor:unconfined\"]", "policy.privileged", "privileged"],
    ["security_opt: [label=disable]", "policy.privileged", "privileged"],
    ["uts: host", "policy.host_namespace", "host_namespaces"],
    ["userns_mode: host", "policy.host_namespace", "host_namespaces"],
    ["cgroup: host", "policy.host_namespace", "host_namespaces"],
    ["network_mode: container:other-env-db", "policy.host_namespace", "host_namespaces"],
    ["pid: container:other", "policy.host_namespace", "host_namespaces"],
    ["volumes_from: [container:other-env-db]", "policy.mount_outside", "outside_mounts"],
  ] as const)("%s → %s, allowed by allow: [%s]", async (svc, rule, feature) => {
    const s = await spec("version: 1\nproject: p", `a:\n  image: x\n  ${svc}`);
    expect(check(s, { allow: [] }).find((f) => f.rule === rule)?.level).toBe("error");
    expect(check(s, { allow: [feature] }).find((f) => f.rule === rule)).toBeUndefined();
  });

  it("refuses a named volume whose driver_opts bind a host path outside the worktree", async () => {
    const s = await top("volumes:\n  loot: { driver_opts: { type: none, o: bind, device: /home/you/.ssh } }\n", "a: { image: x, volumes: [loot:/loot] }");
    expect(check(s, { allow: [] }).find((f) => f.rule === "policy.mount_outside")?.path).toBe("volumes.loot.driver_opts");
    expect(rules(check(s, { allow: ["outside_mounts"] }))).not.toContain("policy.mount_outside");
  });

  it("refuses a named volume with a driver other than local, and an interpolated volume option", async () => {
    expect(rules(check(await top("volumes:\n  v: { driver: some/plugin }\n"), { allow: [] }))).toContain("policy.mount_outside");
    expect(rules(check(await top('volumes:\n  v: { driver_opts: { device: "${X:-/}" } }\n'), { allow: [] }))).toContain("policy.interpolated");
  });

  it("allows a plain named volume and one bound inside the worktree", async () => {
    expect(hasErrors(check(await top("volumes:\n  data: {}\n  cache: { driver_opts: { type: none, o: bind, device: ./cache } }\n"), { allow: [] }))).toBe(false);
  });

  it("refuses an interpolated top-level secret file", async () => {
    const s = await top('secrets:\n  s: { file: "${X:-/etc}/shadow" }\n');
    expect(rules(check(s, { allow: ["outside_mounts"] }))).toContain("policy.interpolated");
  });

  it("allows interpolation in fields the boundary doesn't depend on, and an escaped $$", async () => {
    const s = await spec("version: 1\nproject: p", 'a:\n  image: "x:${TAG:-1}"\n  environment: { A: "${B}" }\n  command: ["sh", "-c", "echo $$HOME"]\n  volumes: ["./a$$b:/x"]');
    expect(hasErrors(check(s, { allow: [] }))).toBe(false);
  });
});

describe("checkRendered: the same rules on `docker compose config --format json`", () => {
  const o = { project: "p", root: "/srv/env/src", compiledDir: "/srv/env/compiled", allow: [] as const };
  // What Compose 2.40 rendered for the red team's compose file: every ${X:-…} filled in.
  const attack = {
    name: "probe",
    services: {
      web: {
        image: "alpine", network_mode: "host", privileged: true, security_opt: ["seccomp=unconfined"],
        volumes: [{ type: "bind", source: "/", target: "/host", bind: { create_host_path: true } }, { type: "volume", source: "loot", target: "/loot", volume: {} }],
      },
    },
    volumes: { loot: { name: "probe_loot", driver_opts: { device: "/home", o: "bind", type: "none" } } },
  };

  it("refuses what interpolation produced", () => {
    expect(checkRendered(attack, o).map((f) => f.rule).sort()).toEqual([
      "policy.host_namespace", "policy.mount_outside", "policy.mount_outside", "policy.privileged", "policy.privileged",
    ]);
  });

  it("allows the compiled stack: binds in the worktree, staged secrets and the edge's inline config", () => {
    const ok = {
      services: {
        web: { image: "x", volumes: [{ type: "bind", source: "/srv/env/src/app", target: "/app" }, { type: "volume", source: "data", target: "/data" }], secrets: [{ source: "API_KEY" }] },
        "pixie-edge": { image: "caddy", configs: [{ source: "pixie_edge_caddyfile", target: "/etc/caddy/Caddyfile" }] },
      },
      volumes: { data: { name: "p_data" } },
      secrets: { API_KEY: { file: "/srv/env/compiled/secrets/API_KEY" } },
      configs: { pixie_edge_caddyfile: { content: ":80 {}" } },
    };
    expect(checkRendered(ok, o)).toEqual([]);
  });

  it("refuses a secret file outside both, and honours the project's allow list", () => {
    const m = { services: { a: { image: "x" } }, secrets: { s: { file: "/home/you/.aws/credentials" } } };
    expect(checkRendered(m, o).map((f) => f.rule)).toEqual(["policy.file_outside"]);
    expect(checkRendered(m, { ...o, allow: ["outside_mounts"] })).toEqual([]);
  });
});

describe("check: the policy lint follows extends, as Compose does at up (design §14.3)", () => {
  const XENV = "x-env:\n  version: 1\n  project: p\n";
  const load = (files: Record<string, string>, links: Record<string, string> = {}) =>
    loadSpec({ repoRoot: ROOT }, memFs(Object.fromEntries(Object.entries(files).map(([k, v]) => [`${ROOT}/${k}`, v])), links));
  const extendsBase = "services:\n  a:\n    image: x\n    extends: { file: base.yaml, service: base_a }\n";

  it("refuses a bind mount an extended file brings in through a symlink to /", async () => {
    const s = await load({ "compose.env.yaml": XENV + extendsBase, "base.yaml": "services:\n  base_a:\n    volumes: [./cache:/host]\n" }, { [`${ROOT}/cache`]: "/" });
    expect(rules(check(s, { allow: [] }))).toContain("policy.mount_outside");
  });

  it("refuses an env_file outside the worktree that an extended file brings in", async () => {
    const s = await load({ "compose.env.yaml": XENV + extendsBase, "base.yaml": "services:\n  base_a:\n    env_file: [/etc/host.env]\n" });
    expect(rules(check(s, { allow: [] }))).toContain("policy.env_file_outside");
  });

  it("resolves a relative path in an extended file against that file's directory", async () => {
    const text = XENV + "services:\n  a:\n    image: x\n    extends: { file: sub/base.yaml, service: base_a }\n";
    const s = await load({ "compose.env.yaml": text, "sub/base.yaml": "services:\n  base_a:\n    volumes: [../../escape:/e]\n" });
    expect(rules(check(s, { allow: [] }))).toContain("policy.mount_outside");
  });

  it("follows a chain and same-file extends, also from a service no profile starts", async () => {
    const text = XENV + "services:\n  a:\n    image: x\n    extends: mid\n  mid:\n    image: x\n    profiles: [never]\n    extends: { file: base.yaml, service: root }\n";
    const s = await load({ "compose.env.yaml": text, "base.yaml": "services:\n  root:\n    privileged: true\n" });
    expect(rules(check(s, { allow: [] }))).toContain("policy.privileged");
  });

  it("refuses extends that leaves the repo, loops, interpolates, or names nothing", async () => {
    const outside = await load({ "compose.env.yaml": XENV + "services:\n  a:\n    image: x\n    extends: { file: ../other/base.yaml, service: b }\n" });
    expect(rules(check(outside, { allow: [] }))).toContain("spec.extends");
    const loop = await load({ "compose.env.yaml": XENV + "services:\n  a:\n    image: x\n    extends: b\n  b:\n    image: x\n    extends: a\n" });
    expect(rules(check(loop, { allow: [] }))).toContain("spec.extends");
    const interp = await load({ "compose.env.yaml": XENV + "services:\n  a:\n    image: x\n    extends: { file: \"${X:-base.yaml}\", service: b }\n" });
    expect(rules(check(interp, { allow: [] }))).toContain("policy.interpolated");
    const missing = await load({ "compose.env.yaml": XENV + extendsBase });
    expect(rules(check(missing, { allow: [] }))).toContain("spec.extends");
  });

  it("checkRendered judges a bind source by its real path on the host", () => {
    const m = { services: { a: { image: "x", volumes: [{ type: "bind", source: `${ROOT}/cache`, target: "/host" }] } } };
    const o = { project: "p", root: ROOT, compiledDir: "/compiled", allow: [] as const };
    expect(checkRendered(m, o)).toEqual([]);
    expect(checkRendered(m, { ...o, realPaths: { [`${ROOT}/cache`]: "/" } }).map((f) => f.rule)).toEqual(["policy.mount_outside"]);
    // A worktree that is itself behind a symlink, as /tmp is on macOS, still holds its own paths.
    expect(checkRendered(m, { ...o, realPaths: { [ROOT]: `/private${ROOT}`, [`${ROOT}/cache`]: `/private${ROOT}/cache` } })).toEqual([]);
  });
});
