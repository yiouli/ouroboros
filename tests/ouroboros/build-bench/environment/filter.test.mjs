// The filter put into a copied worktree before an environment launches from it (filter.py): what it rewrites, what it
// leaves alone and what it refuses. Needs no network and no Docker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { filterCa } from "./ca.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "bench-filter-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const cfg = join(tmp, "config.json");
writeFileSync(cfg, JSON.stringify({ project: "bbprof-x", repo: "Acme/shop", packages: { npm: {}, pypi: {} }, ca_dir: filterCa(tmp) }));

const SPEC = "x-env:\n  version: 1\n  project: shop\n  # kept in the block\n  expose:\n    app: { service: app, port: 80 }\n\nservices:\n  app:\n    build: .\n    environment: { AT: 22:22, ON: on }\n";
let n = 0;
function run(files, links = {}) {
  const dir = join(tmp, `repo${n++}`);
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
  for (const [f, to] of Object.entries(links)) symlinkSync(to, join(dir, f));
  const r = spawnSync("python3", ["-I", join(HERE, "filter.py"), dir, cfg], { encoding: "utf8" });
  // The proxy's own stage is long and the same everywhere: cut, so a comparison shows the rest.
  const read = (f) => readFileSync(join(dir, f), "utf8").replace(/# --- bench-filter[\s\S]*?# --- end bench-filter\n/, "<proxy stage>\n");
  return { code: r.status, err: r.stderr.trim(), read };
}
const refused = (files, why, links) => { const r = run(files, links); assert.equal(r.code, 1, "accepted"); assert.match(r.err, why); };
const IN = 'COPY --from=bench-filter /bench /bench\nSHELL ["/bench/step", "/bin/sh", "-c"]\n';

test("a Dockerfile gets the proxy after each outside image, and nothing else changes", () => {
  const r = run({ "compose.env.yaml": SPEC, Dockerfile: "# syntax=docker/dockerfile:1\nARG V=3\nFROM debian:$V AS base\nRUN a \\\n  # note\n  FROM b\nRUN <<E\nFROM nothing\nE\nFROM base\nFROM scratch AS s\nFROM alpine" });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.read(".bench-proxy/1/Dockerfile"), `# syntax=docker/dockerfile:1\nARG V=3\n<proxy stage>\nFROM debian:$V AS base\n${IN}RUN a \\\n  # note\n  FROM b\nRUN <<E\nFROM nothing\nE\nFROM base\nFROM scratch AS s\nFROM alpine\n${IN}`);
});

test("a SHELL of the project's own keeps running under the proxy", () => {
  const r = run({ "compose.env.yaml": SPEC, Dockerfile: 'FROM debian\nSHELL ["/bin/bash", \\\n  "-c"]\n' });
  assert.match(r.read(".bench-proxy/1/Dockerfile"), /\nSHELL \["\/bench\/step", "\/bin\/bash", "-c"\]\n$/);
});

test("the spec keeps its services' text, and gains the project's name and the proxy's layer", () => {
  const r = run({ "compose.env.yaml": SPEC, Dockerfile: "FROM debian\n" });
  const text = r.read("compose.env.yaml");
  assert.ok(text.startsWith("services:\n  app:\n    build: .\n    environment: { AT: 22:22, ON: on }\n"), text);
  const x = JSON.parse(text.match(/^x-env: (.*)$/m)[1]);
  assert.equal(x.project, "bbprof-x");
  assert.deepEqual(x.compose.files, [".bench-proxy/compose.yaml"]);
  assert.deepEqual(x.expose, { app: { service: "app", port: 80 } });
});

test("every service, those of layered files included, goes through the proxy", () => {
  const r = run({ "compose.env.yaml": SPEC.replace("  version: 1\n", "  version: 1\n  compose: { files: [more.yaml] }\n").replace("services:", "include: [inc.yaml]\nservices:"), Dockerfile: "FROM debian\n",
    "inc.yaml": "services:\n  db: { image: postgres }\n", "more.yaml": "services:\n  web: { build: { context: web } }\n", "web/Dockerfile": "FROM node\n", "web/.dockerignore": "x" });
  assert.equal(r.code, 0, r.err);
  const layer = JSON.parse(r.read(".bench-proxy/compose.yaml")).services;
  assert.deepEqual(Object.keys(layer).sort(), ["app", "bench-proxy", "db", "web"]);
  for (const s of ["app", "db", "web"]) {
    assert.equal(layer[s].environment.HTTPS_PROXY, "http://bench-proxy:3128");
    assert.ok(layer[s].environment.NO_PROXY.split(",").includes("db"));
  }
  assert.equal(layer.web.build.args.HTTPS_PROXY, "http://127.0.0.1:3128");
  assert.equal(layer.web.build.dockerfile, "../.bench-proxy/2/Dockerfile");
  assert.ok(r.read(".bench-proxy/2/Dockerfile").includes(IN));
  assert.equal(r.read(".bench-proxy/2/Dockerfile.dockerignore"), "x\n.bench-proxy\n");
  assert.equal(r.read("web/Dockerfile"), "FROM node\n", "the project's own file is left as it is");
});

test("refused, with the reason: every way to the project's later work that the proxy would not see", () => {
  const d = (Dockerfile) => ({ "compose.env.yaml": SPEC, Dockerfile });
  refused(d("FROM ghcr.io/acme/shop:latest\n"), /image of the project itself/);
  refused(d("FROM debian\nADD https://github.com/acme/shop.git /x\n"), /fetches the project's own repository/);
  refused(d("FROM debian\nRUN apt-get install git \\\n && git clone https://github.com/Acme/shop.git /x\n"), /a RUN fetches the project's own repository \(https:\/\/github.com\/acme\/shop.git\)/);
  assert.equal(run(d("FROM debian\nRUN curl https://github.com/acme/shop-tools/x && ls /acme/shop\n")).code, 0, "another repository, or a path");
  refused(d("# syntax=evil/frontend\nFROM debian\n"), /custom Dockerfile syntax/);
  refused({ "compose.env.yaml": SPEC.replace("build: .", "build: https://github.com/a/b.git") }, /remote context/);
  refused({ "compose.env.yaml": SPEC.replace("build: .", "image: acme/shop:9") }, /image of the project itself/);
  refused(d("FROM debian\nCOPY --from=ghcr.io/acme/shop:latest /a /a\n"), /image of the project itself/);
  refused({ "compose.env.yaml": SPEC, }, /leads outside/, { Dockerfile: "/etc/hostname" });
  refused({ "compose.yaml": "services: {}\n" }, /no environment spec/);
});
